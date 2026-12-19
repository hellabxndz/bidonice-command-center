import { NextResponse, type NextRequest } from "next/server";

/**
 * Coarse gate only: bounces requests without a session cookie to /login. Real authorization
 * (session validity, role, supplier scoping) happens server-side in every page and action.
 */
const PUBLIC = [/^\/login/, /^\/forbidden/, /^\/api\/webhooks\//, /^\/api\/cron\//, /^\/api\/health/, /^\/api\/tiktok\/oauth\/callback/, /^\/api\/labels\/signed\//, /^\/api\/suppliers\/[^/]+\/webhook/, /^\/api\/suppliers\/[^/]+\/connector-webhook/, /^\/_next\//, /^\/favicon/];

export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  if (PUBLIC.some((r) => r.test(pathname))) return NextResponse.next();
  if (!req.cookies.get("boi_session")?.value) {
    if (pathname.startsWith("/api/")) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    const url = req.nextUrl.clone();
    url.pathname = "/login";
    url.search = "";
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = { matcher: ["/((?!_next/static|_next/image).*)"] };
