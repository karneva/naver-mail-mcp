export default function Home() {
  return (
    <main style={{ maxWidth: 560, margin: "64px auto", padding: "0 20px", lineHeight: 1.6 }}>
      <h1 style={{ fontSize: 22 }}>naver-mail-mcp</h1>
      <p>Read-only remote MCP server for one Naver mailbox. Connect an MCP client to <code>/mcp</code>; it signs in with OAuth.</p>
      <p>Tools: <code>list_mailboxes</code>, <code>search_mail</code>, <code>get_mail</code>. Nothing here can send, delete, move or mark mail.</p>
    </main>
  );
}
