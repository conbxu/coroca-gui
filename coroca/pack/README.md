# coroca-pack — Scratchプロジェクトの圧縮保存

coroca の「圧縮保存」を担う、依存ライブラリなしのJavaScriptモジュールです(ブラウザ / Node どちらでも動く ES Modules)。
Scratch本体(scratch-vm / scratch-gui)には依存しません。入力は **パース済みの `project.json` とアセット**、出力は **保存用のバイト列** です。

**ライセンス**: GPL-3.0-only(フォークの scratch-gui と同じ。各ファイルの先頭に SPDX 表記、条文は `LICENSE`)。
**置き場所**: フォークのリポジトリでは `coroca/pack/` に置く(GUIからは相対パスで読み込む)。ブラウザ向けのモジュールは、webpack 4 が読める構文(ES2019まで)だけで書いてあり、テストで見張っている。

## 3つの保存モード

| モード | 中身 | 本家Scratch等で開ける | project.json部の目安(標準比) |
|---|---|---|---|
| 標準 `.sb3` | 通常のZIP | ✔ | 100% |
| 互換圧縮 `.sb3` | **ステージA**(ID短縮 + ブロック辞書の整列)。形式は標準のまま | ✔ (※) | 約45% |
| coroca圧縮 `.coroca`(仮) | **ステージA + B**(構造パック) + brotli/zstd/deflate + アセットのsolid圧縮 | ✘ corocaのみ | 約9〜10% |

※ IDは不透明な文字列なので、付け替えても意味は変わらない設計です。ただし **本物のscratch-vmでの読み込みは、この開発環境(ネットワーク無し)では未検証** です。統合時に実プロジェクトで往復テストをしてください。

## 使い方

```js
import { compactProject, saveCoroca, loadCoroca, isCoroca } from '../../coroca/pack/src/index.js'; // 呼び出し元の位置に合わせた相対パス

// 互換圧縮: 標準のproject.jsonのままID短縮。ZIPへは今まで通り書くだけ
const { project } = compactProject(projectJson, { blockIds: true, variableIds: true, commentIds: true });
zip.file('project.json', JSON.stringify(project));

// coroca圧縮: プロジェクト + アセット(Map<md5ext, Uint8Array>) を1ファイルへ
const { data, report } = await saveCoroca(projectJson, assets, { level: 'max' });

// 読み込み: マジックバイトで判別
if (isCoroca(bytes)) {
  const { project, assets } = await loadCoroca(bytes); // project は標準のproject.jsonと同じ形(IDだけ短い)
}
```

* Node / デスクトップ版: `import '.../src/codec-node.js'` で brotli・zstd・レベル指定付きdeflateが使える。
* ブラウザ: 標準の `CompressionStream` による deflate-raw が自動登録される。brotli / zstd は WASM 版を
  `registerCodec({ id: 2, name: 'brotli', compress, decompress })` で登録する(未登録なら `level: 'max'` は自動でdeflateに落ちる。
  brotli/zstdで保存されたファイルを未登録の環境で開くと、わかりやすいエラーになる)。

### オプション (保存ダイアログのチェックボックス/選択肢に対応させる想定)

| オプション | 既定 | 内容 |
|---|---|---|
| `level` | `'balanced'` | `'fast'` / `'balanced'` / `'max'`。使えるコーデックから自動選択(max→brotli 11, balanced→zstd 9) |
| `codec` | `'auto'` | `'deflate-raw'` / `'brotli'` / `'zstd'` で固定 |
| `compact.blockIds` | true | ブロックIDを短い連番IDへ + 辞書を走査順へ整列 |
| `compact.variableIds` | true | 変数・リスト・ブロードキャストのIDを短縮 |
| `compact.commentIds` | true | コメントIDを短縮 |
| `pack` | true | 構造パック(ステージB)。falseならJSON文字列を圧縮するだけ |
| `solidAssets` | true | SVG/WAVなどをまとめて1本の圧縮ストリームに(PNG/JPEG/MP3は無圧縮で格納) |
| `verify` | true | 保存前にデコードして元と完全一致するか確認。不一致なら 構造パック→汎用パック→JSON の順で安全側へ切替 |

## 取り入れた圧縮手法

**実装済み**
1. ID短縮(ブロック/変数/リスト/ブロードキャスト/コメント)。ランダムな20文字IDは汎用圧縮器にとってほぼ圧縮不能なノイズで、project.jsonの圧縮後サイズの大半を占める
2. ブロック辞書を先行順に整列 → IDも `next` / `parent` も「並び」から復元できるので保存しない
3. シェイプ表: opcode + 入力名/種別 + フィールド名/種別 を1つの番号に。1ブロック = 番号1個 + 値
4. 文字列表 / 変数参照ペア表 / `"10"` のような整数文字列は数値で保存
5. 既定値の省略(スプライトの x=0, volume=100 …)、`md5ext` の省略(= assetId.dataFormat)、assetId を16バイト化
6. 同種配列(リストの中身)を整数配列/整数文字列配列/文字列配列として密に保存
7. deflate / brotli / zstd を選択式に(ファイル内にコーデックIDを持つので、後からコーデックを増やしても古いファイルは読める)
8. アセットのsolid圧縮(似たSVGの重複を活かす)。圧縮済み形式は再圧縮しない
9. 保存時の自己検証と自動フォールバック(データを落とさない)

**次に入れる候補**
* ブラウザ用WASM brotli/zstdの同梱、事前辞書(Scratchのopcode・定型文字列)で小さなプロジェクトも効かせる
* スプライト単位のセクション化(必要なスプライトだけ展開 → コード専用エディタの高速オープン)
* アセットの可逆再圧縮(PNG最適化、WAV→FLAC)。非可逆(SVG最小化、WAV→Opus)はオプトイン
* 差分保存(自動保存)、Worker化 + Transferable

## 実測 (合成データ・Node 22・単一CPU。project.json部のみ)

| 方式 | 10万ブロック | 30万ブロック |
|---|---|---|
| 元のJSON | 21.7 MB | 64.6 MB |
| 標準 .sb3 (deflate 6) | 3,566 KB (100%) | 10,559 KB (100%) |
| 互換圧縮 .sb3 (A → deflate 9) | 1,617 KB (45.4%) | 4,737 KB (44.9%) |
| coroca (A+B → deflate 9) | 382 KB (10.7%) | 1,061 KB (10.0%) |
| coroca (A+B → zstd 9) | 372 KB (10.4%) / 圧縮24 ms | 994 KB (9.4%) / 圧縮64 ms |
| coroca (A+B → brotli 11) | 337 KB (9.5%) / 圧縮1.3 s | 913 KB (8.6%) / 圧縮4.4 s |

* ステージB後(圧縮前)は1ブロックあたり約7バイト(元JSONは約220バイト)。
* 読み込み: `decodePack` は 30万ブロックで約1.5秒、`JSON.parse` は約1.2秒。**展開(inflate)を含めると標準より速い**(標準は64MBのinflateが約1.4秒かかる)が、
  デコードそのものが劇的に速いわけではない。読み込み時間の本丸は、この後のVM側のデシリアライズ。
* **合成データなので数値は目安です。** ユーザーが書いた文字列・数値の多いプロジェクトでは比率はもう少し下がります。
  ID由来のノイズ(本物と同じ形式のランダムID)の性質は実物と同じです。

## ファイル形式 (CRCA v1)

```
"CRCA" | version(1) | projectMode(1: pack / 0: json) | [codec, rawLen, storedLen] x3 (project / アセット索引 / solid) | rawGroupLen | 本体
```
構造パック本体: `version | 文字列表 | ペア表 | シェイプ表 | ペイロード`。ブロックレコードは
`shapeId flags [x y] [parent上書き] 入力値… フィールド値… [mutation] [comment] [extras]`。
子ブロックはストリーム上の「次のレコード」として暗黙に表現し、保留スロットのスタックで親子を復元する(再帰なし)。

## テスト

```
node test/run.mjs                        # 20件: 意味比較(IDに依存しない独立検証器)・往復一致・境界ケース・15万段の一本鎖・3万段のネスト・破損入力・構文の互換性
node test/bench.mjs 300000 60            # Nodeでのベンチ
python3 test/browser-suite.py            # Chromium / Firefox / WebKit で、同じ検証 + 性能計測の比較表 (Playwright必須。ブロック数は --blocks)
python3 test/browser-smoke.py            # Chromiumだけで CompressionStream のみの往復を確認する簡易版
```
`browser-suite.py` は、各エンジンで正しさの検証(10件)と、保存側(compact / pack)・読み込み側(unpack)・deflate・コンテナの計測を行い、エンジンごとの比較表を作ります。
WebKit は Safari と同じ JavaScriptCore なので、手元に Safari が無くても、エンジンの違いによる問題や速度差を見つけられます。
GitHub Actions では `coroca pack browsers` ワークフローが、Node のテストと合わせてこれを実行します。
検証器自身が甘くないことも確認済みです(わざと壊した8パターンを検出するテストあり)。
**未検証**: 実際のScratchプロジェクト、scratch-vm での読み込み(統合時に確認)。

## 統合メモ (coroca本体側でやること)

1. 保存: 「標準」はそのまま。「互換圧縮」は `compactProject()` を通した `project.json` をZIPへ。「coroca圧縮」は `saveCoroca()`(Worker内で実行推奨)
2. 読み込み: 先頭バイトで判別 → `loadCoroca()` の `{project, assets}` を、ZIPの代わりにアセットMapを返すアダプタ経由でVMへ渡す
3. IDを外部が参照するデータ(拡張機能が独自に保存するもの等)がある場合、ID付け替えで参照が切れる可能性がある。その拡張が対応するまでは `compact` の各オプションで切れるようにしてある
4. 実プロジェクトでの往復テスト(開く → 保存 → 再度開く → スクリプト数・変数・実行結果を比較)を、リリース前に必ず行う
