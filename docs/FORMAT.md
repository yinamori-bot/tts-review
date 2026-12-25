# ファイルの形

受け渡しはすべて iCloud Drive の1つのフォルダで行う（シュタイナーの講演録なら `シュタイナー読み上げ/修正作業/`）。

## 講（Mac → アプリ）: `<講のid>.json` ＋ `<audioFile>`

```json
{
  "format": "tts-review/chapter", "version": 1,
  "id": "GA104_黙示録の秘密_第01講",
  "audioId": "100eebb440ccc67a",          // m4a の sha1 の頭16字。版の見分けに使う
  "title": "…", "album": "…", "artist": "…", "heading": "第1講 …",
  "audioFile": "GA104_黙示録の秘密_第01講.m4a", "audioSize": 16959115, "duration": 2150.26,
  "units": [
    { "i": 0, "kind": "heading|para|sentence|inner", "t0": 0.0, "t1": 4.9,
      "display": "画面に出す文", "read": "合成器に渡した字", "key": "倉庫のキー" }
  ]
}
```

`t0` は文の鳴り始め、`t1` は鳴り終わり（次の文との間の手前）。アプリは `t0` で「いまどこか」を決め、「この文を聞く」「元の音」で `t0`〜`t1` を鳴らす。

## 指摘（アプリ → Mac）: `指摘_<講のid>.json`

毎回、その講の指摘を**全部**書き出す（同じ名前で置き換える）。`fresh: true` は前回渡してから新しく入れた、または変えたもの。

```json
{
  "format": "tts-review/feedback", "version": 1, "exportedAt": "ISO",
  "spotScale": 4,                       // verdicts[].spots が ◎○△× の四段（無ければ前の版の ok=良い／ng=だめ）
  "chapter": { "id": "…", "title": "…", "audioId": "…", "passed": false },
  "settings": { "delay": 1 },
  "sentenceSpots": [{ "unit": 31, "spots": [            // 片づいていない指摘の文の「指摘箇所」（アプリが並べる順＝文の順）
    { "issue": "指摘のid", "also": ["同じ所の古い指摘のid"], "s": 12, "e": 14, "text": "徴候的", "kind": "抑揚",
      "foreign": false }                                  // foreign: ほかの文の指摘（一括の確認で当てた語）
  ]}],
  "issues": [{
    "id": "…", "fresh": true, "stage": "sent|answered|done", "resolution": null,
    "unit": 31, "unitKey": "…", "unitText": "…", "unitRead": "…", "audioId": "指摘したときの版",
    "t0": 122.19, "at": 122.46,
    "kind": "読み|抑揚|間|語尾|崩れ|誤植|その他",
    "span": { "s": 12, "e": 14, "text": "徴候的" },
    "reading": "ちょうこうてき", "heard": "ちょうこてき",
    "pattern": "UUUUUU", "heardPattern": "U-DDUU",
    "gap": "少しあける|しっかりあける|短くする|なくす|語の途中で切らない",   // 2026-12-26 より前: 長すぎる|短すぎる|間がほしい|切らないで
    "gapAt": [10], "gapText": "猫が｜一匹",                              // 間の場所。選んだときだけ
    "note": "…",
    "allSame": false,
    "verdicts": [{ "alt": "代案のid|orig:文の番号", "verdict": "good|ok|close|reject|", "note": "…", "at": "ISO",
                   "spots": { "指摘のid": "good|ok|close|reject" } }],   // 指摘箇所ごとの評価
    "group": ["代表のid", "…"], "groupOf": "代表のid",          // まとめた案のときだけ
    "decision": { "choice": "代案のid|none", "instruction": "全部不採用のときの新しい指示", "at": "ISO" },
    "replies": ["受け取った返事のid"]
  }]
}
```

`verdicts` は案ごとの評価とコメント。`verdict` は**文全体**の総合評価（◎良い・○可・△惜しい・×不可）、`spots` は**指摘箇所ごと**の評価（意味は同じ四段。2026-12-10 から。それより前は まとめた案のときだけの ok=良い／ng=だめ で、アプリは開いたときに ◎／× に読み替える）。
指摘箇所は、その文でこれまでに指摘した所すべて（済みも。同じ所・同じ種類は新しい指摘にまとめ、古い指摘のidは `also`）と、一括の確認でその文に当てて採った語・土台にした一括の音の語。文の順に並べたものが `sentenceSpots`。Mac は作り直すときにこの全部を満たす取りを探す。`decision` は指摘ごとの最終判断で、案を一つ選ぶ（`choice` が代案のid）か、`none`（全部不採用）で `instruction` に新しい指示を書く。判断がまだなら `null`。古い版のファイルには `verdict: "adopt"` が出ることがある（良い＋その案に決定、と読む）。

`allSame: true` は「この講の同じ語もまとめて直す」。まずその文で代案を決め、決まった直し方を講の中の同じ語（語の切れ目が合うもの）に当てて、`batch` の返事で返す。

`gapAt` は間のすぐ前の字の番号（`span` と同じ、文の表示の字の数え方）の並びで、その字の**あと**の間を指す。いつも `span` の中。`gapText` は選んだ語のその所に ｜ を入れたもの。「語の途中で切らない」には付かない（切れは字の中のこともあるため）。「短くする」「なくす」では、選ばれていなければ付かない。前の版の値の指摘は、選び直すまで元の値のまま出る（場所はメモにある）。

`baseAlt`（と `baseIssue`）があれば、その指摘は**代案 baseAlt の音を聞いて**付けたもの（案の行の「この案の音で、ほかの所を指摘」）。直した所は良いが、ほかの語がおかしい案に使う。保存したとき、アプリは baseAlt を baseIssue の採用にする（`decision.choice` が baseAlt。一括の確認の音なら `batchPicks` のその文が baseAlt。2026-12-10 から）。Mac は baseAlt を講に入れ、その渡した字から作り、その文の指摘箇所すべて（`sentenceSpots`）を満たす取りを探して、新しい指摘のカードに返す。

`resolution`: `adopt:<代案のid>`（採用）、`closed`（本人が解決にした）、`fixed`（Macが反映済みと返した）。

## 返事（Mac → アプリ）: `返事_<講のid>_<日時>.json`

```json
{
  "format": "tts-review/reply", "version": 1, "chapter": "…", "created": "ISO",
  "items": [{
    "issue": "指摘のid", "id": "返事のid",
    "issues": ["代表のid", "同じ文のほかの指摘のid"],   // 任意: 同じ文の指摘をまとめた案
    "status": "alts|fixed|cannot|question|batch", "note": "Macからのひと言",
    "alts": [{ "id": "…", "label": "案1 ひらがな", "note": "…", "mime": "audio/mp4", "dur": 3.2,
               "data": "base64 の m4a",
               "unit": 70, "unitText": "…" }],          // batch のときだけ: その音がどの文か
    "skipped": [{ "unit": 62, "text": "…", "reason": "採用済みの直しがある" }]   // batch のときだけ
  }]
}
```

講の日付だけを Mac から直すときは、`items` を空にして、次のどれかを一番外側に書く。`firstPassedAt`（ISO。最初の合格の日。合格を外した講にも入る）、`passedAt`（ISO。いま合格の講だけ。最初の合格の日も同じ日になる）、`firstBuilt`（`YYYY-MM-DD`。音を最初に作った日）。

`fixed` を受け取った指摘は「済み」になる。それ以外は「返事あり」になり、本人の評価を待つ。

`issues` があれば、同じ文の指摘をまとめた案。案は代表（`issue`）のカードに出し、ほかの指摘は一覧に別のカードとして出さず、代表のカードの中に一行で出す。最終判断は代表で一度だけ。判断はほかの指摘にも写る（`decision.via` が代表）。指摘箇所ごとの評価（`spots`）は、まとめた案でもそうでなくても、どの案にも付く。

`batch` は一括の確認。`alts` の一つ一つが**別の文**（`unit`）の直した音で、アプリは「元（いまの講のその文）」と「新」を並べる。評価（◎○△×と指摘箇所ごと）は普通の案と同じく `verdicts` で返り、その文で採るものは評価とは別に `batchPicks: [{ "unit": 文の番号, "choice": "代案のid|orig" }]` で返る（`orig` は元のまま。2026-11-26 から。それより前の版は ○＝採用）。
「元」にも「新」と同じ評価が付けられる（2026-12-18 から）。そのときの `verdicts[].alt` は `orig:文の番号`（いまの講のその文の音）。元の音も良いので「元のまま」を採った、などの手がかり。
「元」の行の「この音で、ほかの所を指摘」は、その文への普通の新しい指摘（`baseAlt` なし、いまの講の音に対して）になる。保存したとき、アプリはその一括の確認の `batchPicks` のその文を `orig` にする。`skipped` は当てなかった文とその理由（一覧に出すだけ）。採用済みの指摘に届いても「返事あり」に戻る。
まとめた案（`issues`）の語を一括で当てるときも、`issue` は代表の指摘にする（仲間の指摘は別のカードに出ないため）。指摘箇所に出す語は、アプリがまとめた指摘の中からその文にある語を選ぶ（`allSame` の付いたものを先に。2026-12-22 から）。評価の `spots` もその語の指摘のidで返る。それより前の版は、代表のidで返っていることがある。
