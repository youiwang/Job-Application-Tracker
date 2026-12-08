# Confirmed Evidence Bank

> Copy this file to `shared/evidence_bank.md` (gitignored), or let the `save_confirmed_evidence` MCP tool create and append entries automatically during resume evidence interviews.
> Every entry below represents a **user-confirmed** project fact, scope boundary, engineering trade-off, or measured outcome — never unverified guesses.

## Guidelines

- Distinguish **individual contribution** from **team outcome**.
- Distinguish **measured metrics (with baseline & timeframe)** from **estimates** or **qualitative outcomes**.
- Record **decisions & trade-offs** (what alternative was rejected and why) and **downstream validation** (who adopted it or what changed operationally).

## Confirmed Evidence Log

<!-- Entries appended by save_confirmed_evidence appear below this line -->

### [2026-01-15 14:30] Internal Data Platform & RAG Pipeline (Example)
- **Fact:** Owned end-to-end redesign of daily ingestion and retrieval indexing from ad-hoc cron scripts to idempotent Airflow DAGs with schema validation; personally authored DAG orchestration, backfill logic, and FastAPI query service while collaborating with 1 analyst on evaluation queries.
- **Metrics:** Cut daily pipeline runtime from ~4 hours to 40 minutes (measured over 30 days) and eliminated weekly manual reruns across 12 downstream tables.
- **Tags:** `airflow`, `python`, `rag`, `ownership`, `reliability`

### [2026-01-16 09:45] Query Cost & Latency Trade-off (Example)
- **Fact:** Chose hybrid BM25 + dense vector retrieval with metadata pre-filtering over fine-tuning an embedding model because corpus documents updated daily and labeling budget was zero; validated via 80 real support queries reviewed by CS leads.
- **Metrics:** Improved top-3 answer hit rate from 62% to 84% (measured on 80-query eval set) with p95 query latency under 1.2s.
- **Tags:** `trade-off`, `rag`, `evaluation`, `latency`
