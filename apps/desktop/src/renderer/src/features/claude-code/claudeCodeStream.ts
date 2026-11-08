import type { ClaudeCodeDataEvent, ClaudeCodeTerminalSnapshot } from "../../../../shared/claude-code";

interface Target { write(data: string, replay?: boolean): void; reset(cols?: number, rows?: number): void }

/** Snapshots cover sequence <= N; only later chunks may be replayed after them. */
export class ClaudeCodeStream {
  private generation?: string;
  private sequence = -1;
  private readonly retired = new Set<string>();
  private readonly pending = new Map<string, Map<number, string>>();
  constructor(private readonly target: Target, private readonly resync: () => void) {}

  snapshot(snapshot: Pick<ClaudeCodeTerminalSnapshot, "generation" | "sequence" | "output"> & Partial<Pick<ClaudeCodeTerminalSnapshot, "cols" | "rows">>): void {
    if (this.retired.has(snapshot.generation)) return;
    if (this.generation === snapshot.generation && snapshot.sequence <= this.sequence) return;
    if (this.generation !== snapshot.generation) {
      if (this.generation) { this.retired.add(this.generation); this.pending.delete(this.generation); }
      this.generation = snapshot.generation;
    }
    this.target.reset(snapshot.cols, snapshot.rows);
    this.target.write(snapshot.output, true);
    this.sequence = snapshot.sequence;
    const pending = this.pending.get(snapshot.generation);
    if (pending) for (const sequence of pending.keys()) if (sequence <= this.sequence) pending.delete(sequence);
    this.flush();
  }

  data(event: ClaudeCodeDataEvent): void {
    if (this.retired.has(event.generation) || (event.generation === this.generation && event.sequence <= this.sequence)) return;
    let queue = this.pending.get(event.generation);
    if (!queue) this.pending.set(event.generation, queue = new Map());
    queue.set(event.sequence, event.data);
    if (event.generation === this.generation) this.flush();
    if (event.generation !== this.generation || (queue.size && !queue.has(this.sequence + 1))) this.resync();
  }

  private flush(): void {
    const queue = this.generation ? this.pending.get(this.generation) : undefined;
    while (queue?.has(this.sequence + 1)) {
      this.sequence += 1;
      this.target.write(queue.get(this.sequence)!);
      queue.delete(this.sequence);
    }
  }
}
