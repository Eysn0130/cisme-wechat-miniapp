# 已归档的微信原生检查包

这些旧版检查包保留在提交 `0956207d0003a0a6d551cfa1c58118e921cc3d22`。现行入口为 [当前包验收清单](current-source-acceptance.json)。表中各目录均已逐个核对 Git 树、文件内容和归档副本。含外部引用的原图、已选参考与在用回执仍保留原路径。

如需恢复一组材料，在仓库根目录将下方示例中的目录名换成对应行，输出到新的空目录。保留原图、路径及其配套记录，不覆盖当前验收清单。浅克隆需要先取得表中提交。

```sh
set -e
source_commit=0956207d0003a0a6d551cfa1c58118e921cc3d22
review=docs/evidence/visual/review-native-privacy-f376c8e0-20260922t2325
git rev-parse "$source_commit:$review"
recovery_dir="$(mktemp -d)"
git archive --format=tar -o "$recovery_dir/snapshot.tar" "$source_commit" -- "$review"
tar -xf "$recovery_dir/snapshot.tar" -C "$recovery_dir"
printf '%s\n' "$recovery_dir/$review"
```

## 2026 年 9 月的历史记录

| 目录 | Git 树 | 文件 | 其中图片 |
| --- | --- | ---: | ---: |
| `review-commercial-r4b-7f5fad5f-20260911T194328+0800` | `6a691a64fd495941dc195342fe8d3700ac14cb43` | 16 | 0 |
| `review-native-only-2df3018-20260922t1612` | `696de6e2771cc2c8050d12843ab37a1cae2f88f1` | 19 | 0 |
| `review-native-only-2df3018-20260922t1624` | `5f5f3d5061e894b0b9d4807c86839c8358554e4b` | 19 | 0 |
| `review-native-only-2df3018-20260922t1634` | `1bce5517e337837904bb39754d70bbcedd28ba01` | 19 | 0 |
| `review-native-privacy-f376c8e0-20260922t2325` | `f053b884ed13ac1dd692df10cae528bfcaecf61f` | 62 | 42 |
| `review-r12-pr22-local-6c14135c-20260925` | `feb629bd1c01bc15147a57fdc4bef5af727b1ebb` | 51 | 32 |
| `review-r14-pr22-current-52b96f-20260925` | `d6097dd98d57a15ff9f438aba50ee6d42a3b8a95` | 51 | 32 |
| `review-r15-pr22-current-b907c115-20260925` | `6ccc3d36ce4bf0fc10db3413c2e277cea8c36d6f` | 32 | 13 |
| `review-r16-pr22-current-6e1f8edc-20260925` | `c31c5ac3abd23b25b6a4369a6673fddeb6193169` | 43 | 24 |
| `review-r20-finance-boundary-8d899293-20260925` | `79f97527c97a442924d8ed071256e6c6d00781dd` | 25 | 6 |
| `review-r22-editorial-retirement-9f545990-20260925` | `84a27815c055a2a506ccfc9e40522565c5570661` | 34 | 15 |
| `review-r23-product-placeholder-da564b98-20260925` | `a8bdfdd58302820ac180c134e5f75278322072cb` | 51 | 32 |

合计 422 份文件，其中 196 张图片。旧任务、投稿和进度截图只反映当时的功能。按 PRD 的 TASK-PROOF-REMOVE-01，现版本仅保留旧链接跳转社区和失败重试。
