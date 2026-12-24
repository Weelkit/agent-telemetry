// In Next.js 15 and earlier, call this file middleware.js and export `middleware` instead of `proxy`.
export { proxy } from "@weelkit/agent-telemetry/next";

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
