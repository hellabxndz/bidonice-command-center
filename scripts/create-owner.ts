/**
 * Creates the first OWNER account.
 *   OWNER_PASSWORD='…' npm run create-owner -- --email owner@example.com --name "Owner Name"
 * The password is read from the environment so it never appears in shell history arguments.
 */
import "dotenv/config";
import { prisma } from "../src/lib/db";
import { hashPassword } from "../src/lib/auth/password";

function arg(name: string) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

async function main() {
  const email = arg("email")?.toLowerCase();
  const name = arg("name") ?? "Owner";
  const password = process.env.OWNER_PASSWORD;
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("--email is required");
  if (!password || password.length < 12) throw new Error("Set OWNER_PASSWORD (12+ characters) in the environment");
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) throw new Error("A user with that email already exists");
  const u = await prisma.user.create({ data: { email, name, role: "OWNER", passwordHash: await hashPassword(password) } });
  await prisma.auditLog.create({ data: { actorType: "SYSTEM", action: "user.owner_bootstrap", entityType: "User", entityId: u.id } });
  console.log(`Owner account created for ${email}.`);
}

main().then(() => prisma.$disconnect()).catch(async (e) => {
  console.error(e instanceof Error ? e.message : e);
  await prisma.$disconnect();
  process.exit(1);
});
