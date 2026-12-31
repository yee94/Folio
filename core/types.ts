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
