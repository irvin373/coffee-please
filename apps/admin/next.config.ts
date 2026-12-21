import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  transpilePackages: [
    "@coffee-please/domain",
    "@coffee-please/ui",
    "@coffee-please/server",
  ],
};

export default nextConfig;
