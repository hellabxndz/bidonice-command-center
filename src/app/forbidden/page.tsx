import Link from "next/link";
export default function Forbidden() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 p-6 text-center">
      <h1 className="font-[family-name:var(--font-display)] text-3xl metal">Not available for your role</h1>
      <p className="text-sm text-silver-2">Ask the owner if you need access to this area.</p>
      <Link href="/" className="text-sm underline">Back</Link>
    </main>
  );
}
