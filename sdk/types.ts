export type Op = {
  scope: string;
  actor: string;
  seq: number;
  deps: Record<string, number>;
  key: string;
  kind: "put" | "delete" | "resolve";
  value: string;
};
export type State = {
  scope: string;
  vector: Record<string, number>;
  heads: Record<string, Op[]>;
};
export type Change = { key: string; value: string | null };
export type Table = { name: string; keys: string[]; columns: string[] };
export interface Adapter {
  readonly adapterKind?: 'file' | 'markdown' | 'sqlite';
  scan(): Record<string, string>;
  apply(changes: Change[]): void;
  merge?(base: string, left: string, right: string): string | null;
  close?(): void;
}
