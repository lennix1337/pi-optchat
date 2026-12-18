/**
 * What one agent may start and spend, reserved before a run is admitted and reconciled with what was observed.
 * A reservation is taken in one synchronous step, so two attempts on the last slot cannot both pass. The limits are
 * given at each call by whoever owns them; quota accounting stays the source of consumption and grants nothing.
 */
export interface BudgetLimits { runs: number; paid: number }
export interface BudgetRequest { runs?: number; paid?: number }
export interface Reservation {
  /** Frees the held amounts without spending anything (the run never started). */
  release(): void;
  /** Frees the held amounts and records what was observed; later calls do nothing. */
  settle(observed?: { paid?: number }): void;
}
interface Account { runs: number; paid: number; spent: number }

export class AgentBudget {
  private readonly accounts = new Map<string, Account>();
  private account(agent: string): Account {
    let found = this.accounts.get(agent);
    if (!found) { found = { runs: 0, paid: 0, spent: 0 }; this.accounts.set(agent, found); }
    return found;
  }
  held(agent: string): Readonly<Account> { return { ...this.account(agent) }; }
  reserve(agent: string, request: BudgetRequest, limits: BudgetLimits): Reservation | undefined {
    const runs = request.runs ?? 0, paid = request.paid ?? 0, account = this.account(agent);
    if (account.runs + runs > limits.runs || account.spent + account.paid + paid > limits.paid && paid > 0) return undefined;
    account.runs += runs; account.paid += paid;
    let open = true;
    const close = (spent: number) => {
      if (!open) return;
      open = false;
      account.runs -= runs; account.paid -= paid; account.spent += spent;
    };
    return { release: () => close(0), settle: observed => close(Math.max(0, observed?.paid ?? 0)) };
  }
}
