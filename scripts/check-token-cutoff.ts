/**
 * Does a password change actually retire the tokens issued before it?
 *
 * This is the whole point of stamping passwordChangedAt, and it is on the path
 * every authenticated request takes, so it gets a test of its own. No database
 * and no network: the rule is a pure function in its own module, with no
 * imports, and this calls it directly.
 *
 *   npx tsx scripts/check-token-cutoff.ts
 */
import { tokenRetired } from "../src/utils/tokenCutoff";

let failures = 0;

function check(label: string, got: boolean, want: boolean) {
  const ok = got === want;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) console.log(`        got ${got}, expected ${want}`);
}

const at = (iso: string) => new Date(iso);
const secs = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

console.log("\n-- a password change retires older tokens --");
check(
  "token from yesterday, password changed today",
  tokenRetired(secs("2026-11-28T09:00:00Z"), at("2026-11-29T09:00:00Z")),
  true
);
check(
  "token from a minute before the change",
  tokenRetired(secs("2026-11-29T08:59:00Z"), at("2026-11-29T09:00:00Z")),
  true
);
check(
  "token from thirty days before the change",
  tokenRetired(secs("2026-10-30T09:00:00Z"), at("2026-11-29T09:00:00Z")),
  true
);

console.log("\n-- and leaves newer ones alone --");
check(
  "token minted after the change",
  tokenRetired(secs("2026-11-29T09:00:05Z"), at("2026-11-29T09:00:00Z")),
  false
);
check(
  "token minted a day after the change",
  tokenRetired(secs("2026-11-30T09:00:00Z"), at("2026-11-29T09:00:00Z")),
  false
);
check(
  "token minted in the same second as the change",
  tokenRetired(secs("2026-11-29T09:00:00Z"), at("2026-11-29T09:00:00.400Z")),
  false
);
check(
  "sub-second flooring does not retire a fresh token",
  tokenRetired(
    Math.floor(at("2026-11-29T09:00:00.800Z").getTime() / 1000),
    at("2026-11-29T09:00:00.200Z")
  ),
  false
);

console.log("\n-- it fails open, never shut --");
check("no password change recorded", tokenRetired(secs("2026-11-29T09:00:00Z"), null), false);
check("password change undefined", tokenRetired(secs("2026-11-29T09:00:00Z"), undefined), false);
check("token carried no iat", tokenRetired(undefined, at("2026-11-29T09:00:00Z")), false);
check("iat was not a number", tokenRetired("1764406800" as any, at("2026-11-29T09:00:00Z")), false);
check("iat was NaN", tokenRetired(NaN, at("2026-11-29T09:00:00Z")), false);
check("iat was Infinity", tokenRetired(Infinity, at("2026-11-29T09:00:00Z")), false);
check("password change was an invalid date", tokenRetired(secs("2026-11-29T09:00:00Z"), new Date("nonsense")), false);
check("iat of zero, no change recorded", tokenRetired(0, null), false);

console.log("\n-- the slack is one second, not a loophole --");
check(
  "two seconds before the change is still retired",
  tokenRetired(secs("2026-11-29T09:00:00Z"), at("2026-11-29T09:00:02.500Z")),
  true
);

if (failures) {
  console.log(`\n${failures} case(s) failed.`);
  process.exit(1);
}
console.log("\nAll cases pass.");
