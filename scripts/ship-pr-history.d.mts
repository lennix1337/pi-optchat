export class IncompletePrHistory extends Error {}
export function remoteHistory(pr: { number: number; url: string; headRefOid: string }, read: (args: string[]) => Promise<string>): Promise<{ history: string; commitMessages: { sha: string; message: string }[] }>;
