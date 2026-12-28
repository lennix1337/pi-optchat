/** Canonical pattern for Slack public, private, and DM channel IDs (`C...`, `D...`, `G...`). */
export const SLACK_CHANNEL_ID = /^[CDG][A-Z0-9]{2,20}$/;

/** Canonical pattern for Slack direct-message channel IDs (`D...`). */
export const SLACK_DM_ID = /^D[A-Z0-9]{2,20}$/;

/** Canonical pattern for Slack file IDs (`F...`). */
export const SLACK_FILE_ID = /^F[A-Z0-9]{2,20}$/;

/** Canonical pattern for Slack message timestamps (`<seconds>.<fractional>` with 1..9 fractional digits). */
export const SLACK_TS = /^\d{1,12}\.\d{1,9}$/;

/** Canonical pattern for Slack user IDs (`U...` or `W...`). */
export const SLACK_USER_ID = /^[UW][A-Z0-9]{2,20}$/;

/** Returns whether `value` is a valid Slack channel ID (`C...`, `D...`, or `G...`). */
export function isSlackChannelId(value: unknown): value is string {
  return typeof value === 'string' && SLACK_CHANNEL_ID.test(value);
}

/** Returns whether `value` is a valid Slack direct-message channel ID (`D...`). */
export function isSlackDmId(value: unknown): value is string {
  return typeof value === 'string' && SLACK_DM_ID.test(value);
}

/** Returns whether `value` is a valid Slack file ID (`F...`). */
export function isSlackFileId(value: unknown): value is string {
  return typeof value === 'string' && SLACK_FILE_ID.test(value);
}

/** Returns whether `value` is a valid Slack message timestamp with 1 to 9 fractional digits. */
export function isSlackTs(value: unknown): value is string {
  return typeof value === 'string' && SLACK_TS.test(value);
}

/** Returns whether `value` is a valid Slack user ID (`U...` or `W...`). */
export function isSlackUserId(value: unknown): value is string {
  return typeof value === 'string' && SLACK_USER_ID.test(value);
}
