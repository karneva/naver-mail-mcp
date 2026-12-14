// Access to a Naver mailbox over IMAP.
//
// Reading (list/search/get) opens mailboxes with EXAMINE (readOnly: true), so it never
// sets flags or marks mail as read. The only write is trashMail, which moves messages to
// the Trash folder (recoverable from Naver's 휴지통); nothing here deletes permanently.
// Each call opens its own short-lived connection, which suits serverless functions.

import { ImapFlow, type FetchMessageObject } from "imapflow";
import { simpleParser } from "mailparser";
import { imapConfig } from "./env";

async function withClient<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  const cfg = imapConfig();
  const client = new ImapFlow({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: { user: cfg.user, pass: cfg.pass },
    logger: false,
    socketTimeout: 20_000,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.logout().catch(() => client.close());
  }
}

export interface MailboxInfo {
  path: string;
  name: string;
  specialUse?: string;
}

export async function listMailboxes(): Promise<MailboxInfo[]> {
  return withClient(async (client) => {
    const boxes = await client.list();
    return boxes
      .filter((b) => !b.flags?.has("\\Noselect"))
      .map((b) => ({ path: b.path, name: b.name, specialUse: b.specialUse || undefined }));
  });
}

export interface SearchParams {
  mailbox: string;
  since?: string; // YYYY-MM-DD, inclusive
  before?: string; // YYYY-MM-DD, exclusive
  keywords?: string[]; // matched against subject and sender, OR
  fromContains?: string;
  unseenOnly?: boolean;
  limit: number;
}

export interface MailSummary {
  uid: number;
  date: string | undefined;
  from: string;
  subject: string;
  seen: boolean;
}

// Upper bound on messages inspected per search, to keep a call fast and bounded.
const MAX_SCAN = 500;

function formatAddress(env: FetchMessageObject["envelope"]): string {
  const a = env?.from?.[0];
  if (!a) return "";
  return a.name ? `${a.name} <${a.address ?? ""}>` : (a.address ?? "");
}

export function matchesFilters(summary: MailSummary, params: Pick<SearchParams, "keywords" | "fromContains">): boolean {
  const haystack = `${summary.subject}\n${summary.from}`.toLowerCase();
  if (params.fromContains && !summary.from.toLowerCase().includes(params.fromContains.toLowerCase())) return false;
  const kws = (params.keywords ?? []).map((k) => k.trim().toLowerCase()).filter(Boolean);
  if (kws.length > 0 && !kws.some((k) => haystack.includes(k))) return false;
  return true;
}

/**
 * Date and read-state filtering is done by the IMAP server; keyword and sender filtering
 * is done here on the fetched envelopes. Naver's server-side text SEARCH is unreliable
 * for Korean, so matching locally keeps Korean keywords (서류, 면접, 합격…) working.
 */
export async function searchMail(params: SearchParams): Promise<{ results: MailSummary[]; scanned: number; truncated: boolean }> {
  return withClient(async (client) => {
    const lock = await client.getMailboxLock(params.mailbox, { readOnly: true });
    try {
      const query: Record<string, unknown> = {};
      if (params.since) query.since = new Date(`${params.since}T00:00:00+09:00`);
      if (params.before) query.before = new Date(`${params.before}T00:00:00+09:00`);
      if (params.unseenOnly) query.seen = false;
      if (Object.keys(query).length === 0) query.all = true;

      const uids = (await client.search(query, { uid: true })) || [];
      const newestFirst = [...uids].sort((a, b) => b - a);
      const toScan = newestFirst.slice(0, MAX_SCAN);
      const results: MailSummary[] = [];
      if (toScan.length > 0) {
        for await (const msg of client.fetch(toScan, { uid: true, envelope: true, flags: true }, { uid: true })) {
          const summary: MailSummary = {
            uid: msg.uid,
            date: toIso(msg.envelope?.date),
            from: formatAddress(msg.envelope),
            subject: msg.envelope?.subject ?? "",
            seen: msg.flags?.has("\\Seen") ?? false,
          };
          if (matchesFilters(summary, params)) results.push(summary);
        }
      }
      // Newest first by date; uid breaks ties (uids grow in arrival order).
      results.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "") || b.uid - a.uid);
      return {
        results: results.slice(0, params.limit),
        scanned: toScan.length,
        truncated: newestFirst.length > MAX_SCAN || results.length > params.limit,
      };
    } finally {
      lock.release();
    }
  });
}

export interface MailDetail {
  uid: number;
  mailbox: string;
  date: string | undefined;
  from: string;
  to: string;
  subject: string;
  text: string;
  textTruncated: boolean;
  attachments: { filename: string | undefined; contentType: string; size: number }[];
}

export async function getMail(mailbox: string, uid: number, maxChars: number): Promise<MailDetail | null> {
  return withClient(async (client) => {
    const lock = await client.getMailboxLock(mailbox, { readOnly: true });
    try {
      const msg = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
      if (!msg || !msg.source) return null;
      const parsed = await simpleParser(msg.source);
      const body = (parsed.text ?? htmlToText(typeof parsed.html === "string" ? parsed.html : "")).trim();
      const toField = Array.isArray(parsed.to) ? parsed.to.map((t) => t.text).join(", ") : (parsed.to?.text ?? "");
      return {
        uid,
        mailbox,
        date: parsed.date?.toISOString(),
        from: parsed.from?.text ?? "",
        to: toField,
        subject: parsed.subject ?? "",
        text: body.slice(0, maxChars),
        textTruncated: body.length > maxChars,
        attachments: parsed.attachments.map((a) => ({ filename: a.filename, contentType: a.contentType, size: a.size })),
      };
    } finally {
      lock.release();
    }
  });
}

// Upper bound on messages moved per call, so one mistaken call cannot empty a folder.
export const MAX_TRASH = 50;

const TRASH_NAMES = ["휴지통", "trash", "deleted messages", "deleted items"];

async function findTrash(client: ImapFlow): Promise<string> {
  const boxes = await client.list();
  const bySpecialUse = boxes.find((b) => b.specialUse === "\\Trash");
  if (bySpecialUse) return bySpecialUse.path;
  const byName = boxes.find((b) => TRASH_NAMES.includes(b.name.toLowerCase()));
  if (byName) return byName.path;
  throw new Error("Could not find the Trash (휴지통) folder.");
}

export interface TrashResult {
  trash: string;
  moved: { uid: number; date: string | undefined; from: string; subject: string }[];
  notFound: number[];
}

/**
 * Moves the given messages to Trash. Only uids that exist in `mailbox` are moved, and
 * the result lists each moved message's sender and subject so the caller can report
 * exactly what went. Messages already in Trash are refused: permanent deletion is not
 * offered.
 */
export async function trashMail(mailbox: string, uids: number[]): Promise<TrashResult> {
  const unique = [...new Set(uids)];
  if (unique.length === 0) throw new Error("No uids given.");
  if (unique.length > MAX_TRASH) throw new Error(`At most ${MAX_TRASH} messages per call.`);
  return withClient(async (client) => {
    const trash = await findTrash(client);
    if (mailbox === trash) throw new Error("These messages are already in Trash; permanent deletion is not supported.");
    const lock = await client.getMailboxLock(mailbox);
    try {
      const moved: TrashResult["moved"] = [];
      for await (const msg of client.fetch(unique, { uid: true, envelope: true }, { uid: true })) {
        moved.push({ uid: msg.uid, date: toIso(msg.envelope?.date), from: formatAddress(msg.envelope), subject: msg.envelope?.subject ?? "" });
      }
      const found = moved.map((m) => m.uid);
      if (found.length > 0) {
        const ok = await client.messageMove(found, trash, { uid: true });
        if (!ok) throw new Error("The server refused the move; nothing was trashed.");
      }
      return { trash, moved, notFound: unique.filter((u) => !found.includes(u)) };
    } finally {
      lock.release();
    }
  });
}

function toIso(d: Date | string | undefined): string | undefined {
  if (!d) return undefined;
  const date = d instanceof Date ? d : new Date(d);
  return Number.isNaN(date.getTime()) ? String(d) : date.toISOString();
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
}
