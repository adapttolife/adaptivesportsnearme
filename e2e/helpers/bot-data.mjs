// Synthetic test-only identifiers. Never commit real people's emails, phones,
// or addresses, and always tag any staging/local write records clearly.

export const BOT_TAG = "[BOT-TEST]";

export function botLabel(name) {
  return `${BOT_TAG} ${name}`;
}

export function botEmail(slug = "runner") {
  return `asnm-bot-${slug}@example.test`;
}
