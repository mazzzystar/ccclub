export interface Env {
  KV: KVNamespace;
  /** Anonymous counts, see analytics.ts. Absent in tests and wherever the dataset is not set up. */
  EVENTS?: AnalyticsEngineDataset;
  /** Files under public/. Absent in tests. */
  ASSETS?: Fetcher;
}
