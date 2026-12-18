# ExtractBench pilot tools

These are the versioned sources used by Parsing Service tests. For a new
pilot, use a clean, isolated checkout. Stage the seven Python files from
this directory in a fresh `artifacts/extractbench-pilot/` before hashing
them. The freeze checks expect the evaluation files at that path. Never
overwrite the inputs or manifest of an existing run.

Generate a new freeze manifest from the exact code, model settings and
input hashes. Keep documents, labels, output, manifests, host details and
credentials outside version control. Run inference with only the allowed
inputs. Give labels only to the separate, offline scorer after sealing the
predictions. The harness uses `run-llama/ExtractBench` at
`09a83a2f010123c9f4b34d89520a625f2c1b8308`.
