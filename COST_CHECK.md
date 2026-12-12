# 利用量と費用の検証

定期・バッチ処理、DB・ストレージ操作、外部APIの利用量を変えるPRに適用します。

## 見積と負荷テスト

1. 最大日数の月で、スケジュール、対象数、手動起動とジョブの再実行を含めた月間最大実行回数を求めます。異なる周期のジョブは個別に見積もり、全体では合算します。
2. 実運用と同じ処理を合成データで走らせ、現行と履歴10倍の両方で1回あたりの上限を計測します。走査行数、書込件数、一覧ページ数、外部API試行回数など、課金対象となる件数を処理単位で数えます。API内の再試行はこの実測値に含めます。
3. DBループはループ回数の上限、索引、現行と履歴10倍での実行計画を確認します。DBやエミュレーターが走査行数を提供する場合はその値を測定します。提供しない場合は、取得件数と混同せず、代替の計測方法と、走査行数が未計測であることを記録します。
4. 一覧ループはページサイズと総ページ数、書込は1バッチと1実行の上限を確認します。外部APIは初回を含む最大試行数、待機時間、タイムアウトを定め、連続失敗時も所定の上限内で終了することをテストします。
5. 各課金単位の「1回の実測件数 × 月間最大実行回数」を求め、料金表の単価・無料枠・従量段階を当てはめます。PRには現行と10倍の見積、単価の根拠、計測方法を記載します。公開先では合成データと公開可能な数値を使います。

## CIに渡すデータ

予算JSONはrepoに置き、履歴10倍でも許容する月間の件数と、1実行の許容増幅率を指標別に定義します。下は合成例です。

```json
{
  "maxRunsPerMonth": 100,
  "metrics": {
    "rowsRead": { "monthlyLimit": 20000, "maxGrowthFactor": 2 },
    "apiAttempts": { "monthlyLimit": 500, "maxGrowthFactor": 2 }
  }
}
```

計測テストをPRのコードで実行し、出力を一時ファイルに保存します。下の形で、各場面の実データ件数と1実行で計測した件数を渡してください。複数回計測する場合は各指標の最大値を使います。

```json
{
  "current": {
    "historySize": 100,
    "metrics": { "rowsRead": 80, "apiAttempts": 2 }
  },
  "history10x": {
    "historySize": 1000,
    "metrics": { "rowsRead": 120, "apiAttempts": 3 }
  }
}
```

CIは両シナリオの月間換算と10倍時の増幅を確認し、上限超過、計測値の欠落、設定不備で失敗します。現行の計測値が0の指標では、履歴10倍でも0を求めます。入力は安全に表現できる非負整数を使います。月間実行回数、履歴件数、許容増幅率は正の整数です。

予算、実装、計測テストを同じPRで変える場合は、上限と計測方法の差分もレビューします。料金見積には上の月間換算値と確認日時点の料金表を使います。

## GitHub Actionsで実行

PR用workflowのcheckoutで `fetch-depth: 0` を設定し、比較元のcommitが取得できるようにします。Node.js 24を用意し、以下のように共有アクションを呼び出します。`<固定したコミットSHA>` は共通repoのレビュー済みコミットに置き換えてください。`test:cost` は導入先の計測コマンドです。

```yaml
name: Cost regression

on:
  pull_request:

permissions:
  contents: read

jobs:
  cost:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: "24.22.1"
      - run: npm run test:cost -- --output "$RUNNER_TEMP/cost-report.json"
      - uses: acecore-systems/.github/actions/cost-check@<固定したコミットSHA>
        with:
          base: ${{ github.event.pull_request.base.sha }}
          budget: .github/cost-budget.json
          report: ${{ runner.temp }}/cost-report.json
```

各repoのテストに依存関係の導入が必要なら、計測より前に済ませます。アクション自体はGitとNode.jsのみで動き、計測とチェックに本番接続、認証情報、外部APIは不要です。

`budget` と `report` を両方省略すると、追加・変更したソース行の確認候補だけを表示します。改名だけのファイルや既存行は報告しません。SQLの絞り込みやページング、一覧取得、大量書込、ループ内DB操作、無制限の再試行を示す代表的な書式を確認候補として出します。検査は差分とその前後8行を対象にした文字列照合です。指摘はレビュー用で、実行計画や計測テストも使って影響を確認します。対象言語はJavaScript、TypeScript、SQL、Go、PHP、Python、Ruby、Rustです。

ローカルでは導入先のrepoから次を実行できます。比較対象はチェックアウト中の `HEAD` です。

```sh
node /path/to/.github/scripts/check-cost.mjs \
  --base "$(git rev-parse origin/main)" \
  --budget .github/cost-budget.json \
  --report /path/to/cost-report.json
```
