import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // imapflow and mailparser use Node sockets and streams; keep them out of the bundle.
  serverExternalPackages: ["imapflow", "mailparser"],
};

export default nextConfig;
