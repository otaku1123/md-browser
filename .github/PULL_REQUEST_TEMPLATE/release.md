<!-- リリース PR（develop → main）用。gh pr create --base main --template release.md -->

## X.Y.Z

### 新機能
-

### 改善
-

### 不具合の修正
-

### 開発・ドキュメント
- バージョンを X.Y.Z に上げた（#）

## リリース前の確認

CI の `test`（単体・E2E・スクリーンショット）と `release-check`（バージョン・manifest の権限面・zip のサイズ・ストア文面）が通っていることに加えて、手で確認する項目:

- [ ] `develop` の Pages（/dev/）で主要な変更を一通り触った
- [ ] 拡張の E2E（`extension` / `visual-extension`）がこの PR の CI で通っている。目視したい変更は `npm run ext:try` で開いて確認した
- [ ] 拡張機能の更新時に権限の警告が出ない（manifest の `permissions` / `content_scripts` を変えていない）。変えた場合は PR に `store-permissions` ラベルを付け、`docs/store/listing.md` の権限説明と `privacy.html` を更新した
- [ ] ストアの説明文（`docs/store/listing.md`）とプライバシーポリシー（`public/privacy.html`）が今回の変更と一致している
- [ ] `release-check` のジョブサマリーで zip のサイズ差を見た

## マージ後の作業

- マージすると Tag release ワークフロー（`.github/workflows/tag-release.yml`）が `main` に `vX.Y.Z` タグを付け、Release ワークフローを起動する。Release ワークフローが zip を作り、GitHub Release に添付し、ストアの審査に提出する。Actions で両方のワークフローが成功したことを確認する
- Tag release が失敗したときは、タグを手で push する（Release ワークフローはタグの push で動く）
  ```sh
  git fetch && git tag -a vX.Y.Z origin/main -m "Release X.Y.Z" && git push origin vX.Y.Z
  ```
- ストアの説明文（`docs/store/listing.md`）を変えた場合は、ワークフローは zip をアップロードするだけで審査には提出しない（ジョブサマリーに出る）。デベロッパー ダッシュボードで説明文を `docs/store/listing.md` の内容に合わせてから、ダッシュボードで「審査に提出」する（または `gh workflow run release.yml -f tag=vX.Y.Z -f store=true -f submit=only`）
