/**
 * How many runs one agent may have open, reserved before a run is admitted. A reservation is taken in one synchronous
 * step, so two attempts on the last slot cannot both pass. The limit is given at each call by whoever owns it. Paid
 * runs are not counted here: a model outside the plan needs its own operator grant at spawn and resume.
 */
export interface BudgetLimits { runs: number }
export interface BudgetRequest { runs: number }
export interface Reservation {
  /** Frees the held slots; later calls do nothing. */
  release(): void;
}

export class AgentBudget {
  private readonly open = new Map<string, number>();
  held(agent: string): { runs: number } { return { runs: this.open.get(agent) ?? 0 }; }
  reserve(agent: string, request: BudgetRequest, limits: BudgetLimits): Reservation | undefined {
    const { runs } = request;
    if (this.held(agent).runs + runs > limits.runs) return undefined;
    this.open.set(agent, this.held(agent).runs + runs);
    let live = true;
    return { release: () => { if (live) { live = false; this.open.set(agent, this.held(agent).runs - runs); } } };
  }
}
