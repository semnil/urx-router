# 装置ルーティングモデル

> English version: [../en/device-model.md](../en/device-model.md)

本ツールが扱う YAMAHA URX シリーズのルーティング構造と接続制約を定義する。
これは GUI 上で「接続可能な経路のみ結線できる」制約 (constraint engine) の根拠であり、
コード (`src/models/`) のデータ定義はこのドキュメントと一致させる。

## 出典

- 公式ブロックダイアグラム: `USB AUDIO INTERFACE URX44V URX44 URX22 Block Diagram`
  (Yamaha Corporation, 2026、ファイル ID `MWEM-D0`)。
  URL: <https://download.yamaha.com/download/files/2927153/>
- 公式ユーザーガイド (HTML): <https://manual.yamaha.com/audio/music_audio_production/urx44_urx22/ug/en-US/>

> 著作物のため PDF 自体はリポジトリに含めない。構造を本ドキュメントに自分の表現で再構成する。

ブロックダイアグラムは必要だが、それだけでは足りない。入力のソースを選んだときに実機が何をするかと、出力側の
固定の結線がどう振る舞うかは、ダイアグラムに出てこない。下の規則のうち、それに当たるものは、ユーザーガイドと
実機そのものに基づく。

## 機種パラメーター

| 項目 | URX22 | URX44 | URX44V |
| --- | --- | --- | --- |
| モノ入力チャンネル | CH1–2 | CH1–4 | CH1–4 |
| ステレオ入力チャンネル | CH3/4, 5/6, 7/8, 9/10 | CH5/6, 7/8, 9/10, 11/12 | CH5/6, 7/8, 9/10, 11/12 |
| MIC/LINE combo 入力 | 2 (2 は Hi-Z) | 4 (3/4 は Hi-Z) | 4 (3/4 は Hi-Z) |
| MIC IN (front mini) | あり (MIC/LINE 1 入力に内部結線) | 同左 | 同左 |
| AUX IN | あり | あり | あり |
| アナログ出力 | MAIN OUT | MAIN OUT + LINE OUT | MAIN OUT + LINE OUT |
| USB ポート | MAIN(32bit) + SUB(16bit) | MAIN + SUB | MAIN + SUB |
| USB DAW 録音 ch | 10 | 12 | 12 |
| microSD 録音 | なし | あり (最大16track) | あり |
| HDMI | なし | なし | IN / THRU (8→2 down-mix) |
| MIX Bus | STEREO + MIX1 + MIX2 | 同左 | 同左 |
| FX Bus | FX1 + FX2 | 同左 | 同左 |

## 信号フロー概略

```mermaid
flowchart LR
  subgraph IN[入力ソース]
    ML[MIC/LINE 1/2, 3/4]
    AUX[AUX IN]
    SD[microSD Playback]
    UMA[USB MAIN A/B/C]
    UDAW[USB DAW 1/2 … 11/12]
    USUB[USB SUB]
    HDMI[HDMI down-mix]
  end

  subgraph CH[ミキサーチャンネル]
    MONO["モノ CH<br/>Ф→HPF→GATE→COMP→EQ→INS FX"]
    ST["ステレオ CH<br/>EQ→DUCKER"]
  end

  subgraph BUS[Bus]
    STEREO[STEREO MAIN]
    MIX1[MIX 1]
    MIX2[MIX 2]
    FX1[FX 1]
    FX2[FX 2]
    STREAM[STREAMING]
    MON[MONITOR 1-2]
    OSC[OSCILLATOR]
  end

  subgraph OUT[出力]
    MAIN[MAIN OUT]
    LINE[LINE OUT]
    USBOUT[USB MAIN OUT A/B/C - SUB]
    SDREC[microSD Rec]
    DUCK[Ducker 1-4 Source]
  end

  IN --> CH
  MONO --> STEREO & MIX1 & MIX2 & FX1 & FX2
  ST --> STEREO & MIX1 & MIX2 & FX1 & FX2
  FX1 & FX2 --> STEREO & MIX1 & MIX2
  MIX1 & MIX2 -->|TO ST| STEREO
  OSC -->|ON/OFF| STEREO & MIX1 & MIX2 & FX1 & FX2
  STEREO & MIX1 & MIX2 --> STREAM & MON
  STEREO & MIX1 & MIX2 --> MAIN & LINE & USBOUT & SDREC
  STREAM --> MON
  STREAM & MON --> MAIN & LINE & USBOUT & SDREC
  MONO & ST -->|ダイレクトアウト| MAIN & LINE & USBOUT & SDREC & MON
  MONO & ST & STEREO & MIX1 & MIX2 -->|key| DUCK
```

## 接続の決定点 (constraint engine の根拠)

ルーティングは自由結線ではなく、装置内の固定信号路に対する **限られた決定点** で構成される。
各決定点は「接続元の集合」と「受け口の多重度」を持つ。本ツールはこれを `RoutingRule` として表現する。

接続種別 (`kind`):

- `source` — 受け口は **1 本のみ** (セレクター)。チャンネルの入力ソース選択、Bus のソース選択。
- `patch` — 受け口は **1 本のみ** (出力パッチ / Signal Assign)。**ただし出力** (MAIN / LINE と USB 出力)
  **は例外**で、MONO IN ペアの 2 チャンネルを 2 本の結線として受ける (後述 §5・§6)。
- `key` — 受け口は **1 本のみ** (Ducker のサイドチェイントリガー選択)。`source` と同じセレクターだが、
  モノペアのソースミラーリングを持たないため独立した種別とする (後述 §10)。
- `record` — 受け口は **1 本のみ** (microSD Rec のトラックペアごとのソース選択、後述 §8)。
- `send` — 受け口は **複数可** (Bus はミックス加算)。レベル/パン/PRE-POST/ON を持つ。チャンネル/FX から Bus への Send。
  ただし固定の主フェーダー経路 (CH/FX チャンネル → STEREO) は LEVEL/PAN + **STEREO アサイン ON** のみで **PRE/POST を持たない** (後述 §2)。
- `sendSwitch` — 受け口は **複数可** だが **ON/OFF のみ** (個別のレベル/パンを持たない Send)。MIX→STEREO の「TO ST」Send。

> `source` / `patch` / `key` / `record` の受け口は選択ワイヤーを 2 本受け付けない (ソースは 1 本のみ)。
> 唯一の例外は MONO IN ペアの片チャンネルを受けている出力 (MAIN / LINE か USB 出力) で、そのチャンネルの相方を
> 2 本目として受ける。それ以外の 2 本目と 3 本目は受けない (§5・§6)。STREAMING のソースは「1 本まで」ではなく
> 「ちょうど 1 本」に保つ — 本体のリストに None が無いためである (§4)。
> `key` のワイヤーはキャンバス 上で `source` と同じ青のセレクター色で描画される。

### 1. チャンネル入力ソース (`source`, 受け口 1 本)

各ミキサーチャンネルは以下から入力ソースを 1 つ選択する。MIC/LINE と USB DAW は実機の入力選択が
2ch ペア単位 (1/2, 3/4 / 1/2…11/12) のため、それぞれ 1 つのソースノードで表す。front mini ジャックは
MIC/LINE 1 入力に内部結線され、独立したソース選択肢としては存在しない。

| 選択肢 | URX22 | URX44 | URX44V |
| --- | --- | --- | --- |
| MIC/LINE 1/2 | ✓ | ✓ | ✓ |
| MIC/LINE 3/4 | — | ✓ | ✓ |
| AUX IN | ✓ | ✓ | ✓ |
| microSD Playback | — | ✓ | ✓ |
| USB MAIN A / B / C | ✓ | ✓ | ✓ |
| USB DAW 1/2 … N | ✓ (…9/10) | ✓ (…11/12) | ✓ (…11/12) |
| USB SUB | ✓ | ✓ | ✓ |
| HDMI (down-mix) | — | — | ✓ |

> URX44V では全チャンネル (CH1–4, 5/6, 7/8, 9/10, 11/12) が USB MAIN A/B/C・USB DAW 各ペア・USB SUB を
> 入力ソースとして選択可能 (実機確認済み)。
>
> **モノ CH のペア連動**: CH1–4 は CH1/2・CH3/4 がペアを成し (モノ CH が CH1–2 の URX22 は CH1/2 のみ)、
> 片方の入力ソースを確定するともう片方も同じソースに確定する (例: CH1 で MIC/LINE 1/2 を選ぶと CH2 も
> MIC/LINE 1/2 になる)。本ツールは同一ソースノードを両 CH へ結線して表現する (L/R は CH の位置で暗黙的に決まる)。
>
> **チャンネルがソースによって表示するもの**: 入力段 — +48V・A.Gain・Clip Safe・HI-Z — は実機では MIC/LINE の
> ジャックごと、D.Gain はデジタルソースごとにあり、チャンネルは自分が読むものを適用する。MIC/LINE のモノ CH は
> 位置が指すジャック (CH1 → ジャック 1、CH2 → ジャック 2)、MIC/LINE のステレオ CH はペアの両方のジャック、デジタル
> ソースの CH はそのソースの D.Gain を読み、ソースの無い CH (None) は入力段を一切表示しない。同じジャック・ソースを
> 読む 2 つの CH は 1 つの値を表示し、設定する。アプリがどう保持し書き込むかは architecture.md
> 「入力段: ジャックとソースに置く」。
>
> **ステレオ CH は一度に片側**: 本体の画面はステレオ CH を片側ずつ表示し — 名前欄と `‹` `›` がどちらかを選ぶ —
> 1 つの [Ф] は表示中の側を反転する。ソースがデジタルでも MIC/LINE と同じ (両側の極性は別々のパラメーター)。
> 表示する側はソースの切り替えとシーンの呼び出しでは変わらない。LCD の選択は選択中のステレオ CH の側を示し、
> それを書くと選択と側の両方が移る。
>
> **All Input / All USB DAW はソースではない**: INPUT 画面の `[All Input]` / `[All USB DAW]` ボタンは
> 固定テーブルに従って入力ソースを書き換える一括設定アクション (ユーザーガイド「Dedicated channel
> screen > INPUT screen」)。All USB DAW は全チャンネルを書き換える: CHn/n+1 = USB DAW n/n+1。All Input
> は表に載るチャンネルだけを書き換え、残りはそのまま — URX44V / URX44 は CH1/2 = MIC/LINE 1/2・
> CH3/4 = MIC/LINE 3/4・CH5/6 = AUX IN で、CH7/8 以降は更新しない。URX22 は CH1/2 = MIC/LINE 1/2・
> CH3/4 = AUX IN で、CH5/6 以降は更新しない。チャンネルごとに選択するソースではないため、ソースノード
> としては扱わない。
>
> **新規プランの工場初期ソース**: `新規` 計画は各チャンネルにキャプチャ済みの工場ソースを結線する。
> モノ CH は MIC/LINE (CH1/2 ← MIC/LINE 1/2・CH3/4 ← MIC/LINE 3/4)、ステレオ CH は CH5/6 = AUX・
> CH7/8 = USB MAIN A・CH9/10 = USB MAIN B・CH11/12 = USB MAIN C (ステレオソースはステレオチャンネルの入力ソースの選択から読み取り・
> URX44V 実機確認・URX44 同一)。URX22 はステレオ位置で 1 ペア下げた CH3/4 = AUX・CH5/6 = USB MAIN A・
> CH7/8 = USB MAIN B・CH9/10 = USB MAIN C (工場出荷時に初期化した URX22 で確認)。

### 2. チャンネル → Bus send (`send`, 受け口 複数可)

各チャンネル出力は以下の Bus へ Send する。**いずれも固定 (`fixed`) = 常時結線・削除不可**:
実機は Send ルーティングの削除を持たず、各先に **ON スイッチ (SEND_ON) とレベル**があるだけなので、
これに合わせる (ON/OFF は接続パラメーター `params.on` (既定 ON) で保持する)。LEVEL は共通の **level_gain** スケール **-∞ … +10.00 dB** (UG p155・スライダー
最下=-∞ off、1 ステップ上が -96.0 dB)。全フェーダー/Send/モニターが共有する。このスケールは連続値ではなく
**離散かつ非均一なグリッド** (低域は粗く・0 dB 付近ほど細かい) で、これは実機の画面が提示する値の集合である。
このため例えば -15.0 dB は本体で入力できない (隣接する刻みは -16 / -14 と飛ぶ)。スライダーはこのグリッドを
**インデックスで走査**し、各刻みに等しい移動量を与えるので 0 dB 付近の密な刻みが詰まらない (`core/levels.ts`)。
ただし**制御リンク経由でグリッド外の値を書くと、実機は丸めずに保持する** — 書いた値はそのまま読み戻り、
notify でも告知される。つまりこのグリッドは
**実機の UI が提示する集合**であって、保存が受け付ける集合ではない。読み戻しが入口でスナップしないのは
それゆえで (architecture.md)、プランは実機が実際に持つ値を述べる。
PAN/BAL は実機スケール
**L63 – C – R63** (UG は C を中央=nominal と記載・L63/R63 がハードパン端)。PRE/POST は **その Send を
STEREO 主フェーダー (= CH → STEREO のレベル) より前 (PRE) で取るか後 (POST) で取るか**を示す。
基準である STEREO Send 自身は PRE/POST を持たない。

- STEREO — チャンネルの主フェーダー経路。ブロックダイアグラムでは破線の SEND ブロックの
  *外側*にあり、LEVEL/PAN + **STEREO アサイン ON/OFF** を編集可。この ON はファーム V1.3 で追加された
  **フェーダー後段の SEND TO STEREO スイッチ** (`params.on`・既定 ON) で、**チャンネルマスター (CH_ON) とは独立**
  (CH_ON はチャンネル全体を、この ON は STEREO への send だけを切る)。**PRE/POST は持たない** (この経路が
  PRE/POST の基準点のため)。初期レベルは **unity (0 dB)**。コンソールではヘッドの **MUTE チップ** がこの STEREO
  アサインを切り替え (MIX ストリップの MUTE が TO ST send を切り替えるのと同じ)、チャンネルマスター (CH_ON) は
  **スクリブル電源 LED** が担う (オフのときストリップが減光する・グラフの mute ノードと同じ)。
- MIX 1 / MIX 2 — LEVEL/PAN/**PRE/POST** + **ON/OFF (SEND_ON)**。初期は **-∞ (オフ) ・ON**。
- FX 1 / FX 2 — LEVEL/**PRE/POST** + **ON/OFF (SEND_ON)** (FX Bus への Send はモノで **PAN を持たない**)。初期は **-∞ (オフ) ・ON**。

全 Send は常時結線である。本数は URX44 / URX44V で 48 本 (8 CH × 5 (STEREO・MIX 1/2・FX 1/2) + 2 FX × 3
(STEREO・MIX 1/2) + 2 MIX→STEREO)、CH が 6 本の URX22 で 38 本。URX44V と URX22 の本数は実機で確認し、URX44 の
本数は公式ブロックダイアグラムに基づく (実機では未確認)。そのため削除での整理はできず、代わりに
**off (`params.on=false`) / レベル -∞ の Send は盤面で減光＋細い破線**で
後退させ、有効な経路だけが浮かび上がるようにする。ツールバーの **「OFF send を隠す」** トグルでこれらを
完全に隠せる (既定は表示)。MIX → STEREO の TO ST スイッチ (§3) も同じ off 減光の対象。

> **BUS Type (MIX 1 / MIX 2、CH SETTING)。** 各 MIX Bus は VARI (Send ごとに可変レベル。既定でツールが
> モデル化する挙動) か FIXED。FIXED の Bus では **Send が持つのは ON だけ**になる: 実機は Send 元の
> フェーダーの後で固定レベルで取り出し、位置は Send 元自身の PAN / BAL に従うので、Send の LEVEL・PRE/POST・
> PAN は効かない (3 つとも書込は受理され、読み戻しも書いた値を返す)。**Pan Link** は各 Send の
> PAN を Send 元自身の PAN / BAL に追従させ、個別 PAN を編集不可にする: 実機はその MIX への send のパンを Send 元の
> PAN / BAL にそろえ、send のパンが書かれると Send 元を動かすので、アプリはリンク中の MIX へ send のパンを書かない。計画の send の
> パンは Pan Link が入ると Send 元のパンになり、入の間は Send 元に追従し、切ると実機でも計画でも Send 元のパンのまま残る。実機は BUS Type が
> FIXED になると Pan Link を切り、アプリで FIXED を選ぶと計画の Pan Link も切れ、VARI に戻しても切のまま。両方を持つ文書は、BUS Type を先に、Pan Link を後に書く。どちらも MIX Bus ノードに保持し、接続パネルは
> FIXED で LEVEL・PRE/POST・PAN を隠し、かかっているものごとに短い注記を表示する。Pan Link 中は PAN を残し、send のパンを
> 回すと実機の SEND TO 画面と同じく Send 元自身の PAN / BAL が動き、リンク中の send がそろう。CONSOLE も SENDS ラックで
> 同じ規則を適用し、FIXED ではその MIX への send に ON だけを残し (PRE の場所は空け、ミニフェーダーはつまみの無い溝にし、
> SEND PAN の列はバス名だけでノブを持たない)、Pan Link 中は
> SEND PAN ノブでストリップを動かす。MIDI も同じで、ロック中の値に割り当てたコントロールは何も書かない。
> 盤面も鳴らない send の判定で同じ規則に従う: FIXED の Bus への Send を減光・点線で描くのは ON が OFF のときだけで、
> 実機が使わない -∞ のレベルを保持しているだけでは点線にしない。

> 盤面上では PRE の MIX/FX Send を **破線＋ソース直後の琥珀色「PRE」タップマーカー**で表示し、接続を選択せずに
> 視認できる。POST (既定) は実線・無印。FIXED の MIX Bus への Send も、タップの値によらず実線・無印
> (実機がフェーダーの後で取り出すため)。画像出力 (PNG/PDF) にも反映される。

### 3. Bus 間 (`send` / `sendSwitch`)

- FX 1 / FX 2 チャンネル → STEREO / MIX 1 / MIX 2 (`send`。**いずれも固定** = 常時結線・削除不可。実機は Send
  ルーティングの削除を持たず、各先に **ON スイッチ (SEND_ON) とレベル**があるだけのため、これに合わせる
  (§2 の入力チャンネル → Bus Send と同じ固定＋`params.on` モデル。全 Send で統一)。
  - **チャンネル → STEREO** は FX の主経路で **PRE/POST なし**・**STEREO アサイン ON/OFF あり** (LEVEL/BAL +
    V1.3 のフェーダー後段 ON `params.on`・主経路は PRE/POST の基準点)。
  - **MIX 1/2 への Send** は LEVEL/BAL/**PRE/POST** + **ON/OFF (SEND_ON)** を持つ。ON/OFF は接続パラメーター
    (`params.on`、既定 ON) で保持し、コンソールの **MIX 1/2 ラック有効チップ**で切り替える。
  - 初期レベルはいずれも **-∞ (オフ)** でシードし、上げるまで加算されない。**工場出荷状態は全て ON**
    (SEND_ON=1・レベル -∞) で、`新規` 計画にも ON でシードする。
  - 各 FX チャンネルは独自の**チャンネル ON/OFF** (ミュート) も持つ。入力チャンネルの CH_ON と同じ扱いで、
    **工場出荷状態は FX 1 / FX 2 とも ON**。これはコンソールの**スクリブル電源 LED** — ヘッド MUTE は
    → STEREO アサインの ON/OFF を指す (send ごとの ON/OFF は SENDS ラックにある) ため、チャンネルマスターが
    オフのときはストリップが減光する (電源 LED 消灯)。盤面のノードも同様に減光し MUTE タグが付く。
  - MIX 1 / MIX 2 Bus も独自の**マスター ON/OFF** を持つ (STEREO マスターの ON と同じ Bus マスタースイッチ・
    工場 ON)。MIX → STEREO の TO ST スイッチとは独立。コンソールの**電源 LED** (またはグラフのインスペクター)
    で編集する — マスターがオフのとき MIX ストリップが減光する (チャンネルマスターの
    オフを示すのと同じ表示)。STEREO / MIX のインスペクターのトグルは FX チャンネルと同じ「チャンネル」
    ラベルで Parameters セクション最上部に並ぶ。
  - STEREO マスターと各 MIX Bus は**マスター BALANCE** も持つ — Bus 出力の L/R バランス (±63・中央 0。
    MIX は Bus ごとに L/R instance 連動)。編集はグラフのインスペクター (フェーダーの下) と
    CONSOLE の master / MIX ストリップ (`BAL` ノブ)。**Pan Link を ON にしても実機は BALANCE ラベルのまま**:
    Pan Link は各 *Send* の pan をソースチャンネルに追従させるもので、Bus 出力バランスとは独立。
- OSCILLATOR → STEREO / MIX 1–2 / FX 1–2 (`sendSwitch`、加算 Send ではなく ON/OFF
  アサイン。オシレーターは単一のグローバルレベルを持つ。ステレオ宛先はワイヤーに独立 L/R
  (`oscL` / `oscR`) を保持し、FX Bus はモノ)
- MIX 1 / MIX 2 → STEREO (`sendSwitch`、ブロックダイアグラムの MIX 1–2 OUT 内「TO ST」。**固定** = 常時結線・
  削除不可。ON/OFF のみで独立した LEVEL/PAN は持たない。on/off は接続パラメーター `params.on` (TO ST スイッチ・
  **工場出荷は OFF**) で保持し、off は盤面で減光表示する。実機反映: ステレオ MIX の L インスタンスの
  TO ST スイッチ。実機 param-notify で確定)

> **Post Fader Send for FX (DAW Integration メニュー、V1.2 以降)。** 各 FX Bus は MIX Bus から
> **post-fader** で追加供給できる (FX 1 ← MIX n、FX 2 ← MIX n)。対応 DAW ソフト接続時のみ表示される
> DAW Integration 専用の設定で、プランではモデル化**しない**。SIM ビューは
> DAW Integration 中のライブ同期の間だけ、これを表示して書く (architecture.md の「SETUP > Software Integration」)。

### 4. ストリーミング / モニターソース (`source`, 受け口 1 本)

- STREAMING 入力ソース ← STEREO OUT / MIX 1 OUT / MIX 2 OUT (DELAY あり)
- MONITOR 1–2 ソース ← STEREO OUT / MIX 1 OUT / MIX 2 OUT (MONO) が実機の一覧。ほかに制御リンクから書いた STREAMING・
  もう片方の MONITOR・全チャンネル (後述)

**STREAMING のソースは常にちょうど 1 つである。** 本体の STREAMING のソース選択シートは STEREO・MIX 1・
MIX 2 だけを出し、None を持たない (MONITOR のシートは None も出す)。アプリも STREAMING を同じように保つ
(`DeviceModel.requiredSources`、工場出荷の選択は STEREO): 新規プランは STEREO → STREAMING を持ち、
STREAMING のソースを記述しない文書は読み込み時にその結線を与えられてステータス行でその旨を伝え、別の
ソースを STREAMING へ描画すると持っている結線を置き換え (アンドゥ 1 回分)、最後の結線は削除できない
(インスペクターはその結線に削除ボタンを出さず、置き換え方を伝える)。書き込みが STREAMING のセレクター
の両半分へも片半分へも NONE を送ることは無い (プランが別々に持つ半分 — 後述 — はそもそも書かない)。
それでも実機がそこに NONE を持つことはある (ソフトウェアの書き込みで
至るため): それを見つけた Fetch とライブ同期の開始は、代わりに STEREO をプランに与えてステータス行でその旨を
伝え、次の書き込みが実機を STEREO にする (ライブセッションでは、操作者の次の編集が始める flush)。リストに無いソース (チャンネルの
スロット) を見つけた読み出しはそれを取らず、STREAMING を未読み出しとし、ライブ同期は開始しない。それでも
プランが STREAMING の結線を持たないことはある — NONE を見つけた follow の読み出しと `.urxf` 取り込みである。
その結線を取り除くアンドゥ / リドゥ (そのようなプランへ描画したソースのアンドゥ、または実機の読み出しが
STREAMING のソースを動かした後に再生するエントリー) は代わりに保留し、状態行がそう伝える。ソースを 1 本だけ受ける
入力に 2 本を残すアンドゥ / リドゥも同じである。STREAMING の結線が無いプランの書き込みはこのセレクターへ何も送らず、
STREAMING へソースを描画するまで実機は現状を保つ。

**これらのソースはどれも L と R の 2 つの半分として保存される。** 実機の選択シートが出すのは 1 つのソースを順に
並べたものだけだが、実機は制御リンク経由の書き込みが与えた半分の組をそのまま保持する — L に STEREO の R 側・R に
L 側、両半分に MIX 1 の L 側、片半分を空。MONITOR は、実機のシートに無いソース — チャンネル・STREAMING・もう片方の
MONITOR (自分の出力は自分へ戻る回り道になるので除く) — も、制御リンクから書けばどちらの半分でも受けて保持する。アプリの
規則はこれらを MONITOR のソースとして受ける。読み出しは両半分を読み、そのような形をレーンを持つ結線として持ち
([architecture.md](architecture.md) 「出力の L と R を別々に持つ」)、そのようなソースはどの書き込みもどちらの
半分にも送らない: 実機は持っている半分をそのまま保つ。STREAMING では、リストに無いソース (チャンネルのスロット) を名指す半分は、ソース全体と同じく取らない。

STREAMING チャンネルは **DELAY** を持つ (DELAY 画面、STREAMING チャンネル専用)。on/off、**Delay Time**
(1.00 … 1000.00 ms、0.01 ms 単位で運ぶ。実機の ms のつまみは 1.00 ms、押し込みながらなら 0.02 ms 刻みで、値が
持つ端数を保って動くので、0.02 ms の格子上の値は格子上に、外れた値は外れたまま動き、アプリのコントロールも同じように
動く)、**Frame rate** セレクター (24 / 25 / 29.97D / 29.97 / 30D / 30 / 60 /
120) で構成される。遅延量は単一の時間値で、Frame rate はその時間をフレーム数で表示する際の換算にのみ影響し、
遅延そのものは変えない。結線ではなくストリーミング Bus ノード (インスペクターの DELAY セクション) で編集する。

### 5. 出力パッチ (`patch`, 受け口 1 本)

アナログ出力 (MAIN / LINE) のソース選択。

| 出力 | 選択可能ソース | URX22 | URX44/44V |
| --- | --- | --- | --- |
| MAIN OUT | STEREO / MIX1 / MIX2 / STREAM / MONITOR1 / MONITOR2 (実機の一覧)、CH 1–N OUT / MONO IN ペア (制御リンク経由) | ✓ | ✓ |
| LINE OUT | 同上 | — | ✓ |

実機の一覧が出すのは Bus だけだが、実機は制御リンクから書いたチャンネルも、どちらの半分でも受けて保持する。アプリの
規則は MAIN / LINE のチャンネルを USB 出力と同じに扱う: 結線 1 本か、MONO IN ペアの 2 チャンネルを 2 本の結線として
受け、L = 主チャンネルのスロット・R = 相方のスロットで書く (§6)。

パッチは L と R の 2 つの半分として保存され、実機は制御リンク経由の書き込みが与えた半分の組をそのまま保持する:
L に STEREO の R 側・R に L 側、L にチャンネル・R に MIX 1 の R 側、片半分を空。読み出しは両半分を読み、そのような
形をレーンを持つ結線として持ち、そのようなパッチはどの書き込みもどちらの半分にも送らない: 実機は持っている
半分をそのまま保つ ([architecture.md](architecture.md) 「出力の L と R を別々に持つ」)。

> PHONES 1 / 2 / front は MONITOR 1 / MONITOR 2 / MONITOR 1 への **1 対 1 固定結線**で
> ソース選択を持たないため、DAW Rec と同様に**編集対象ノードとして表現しない**
> (ユーザーガイド: 「Monitor 1、2 の信号は PHONES 1、2 から出力されます」)。

### 6. USB OUT Signal Assign (`patch`, ソース 1 つまたは MONO IN ペア)

| 出力 | 選択可能ソース |
| --- | --- |
| USB MAIN OUT A / B / C | STEREO OUT / STREAM OUT / MIX1 OUT / MIX2 OUT / CH 1–N OUT / MONO IN ペア (実機の一覧)、MONITOR 1 / MONITOR 2 (制御リンク経由) |
| USB SUB OUT | 同上 |

実機は制御リンクから書いた MONITOR も、どちらの半分でも受けて保持する。アプリの規則はこれを受ける。

実機の一覧は、単独のチャンネルと並べて各 MONO IN ペアを項目として持つ。ペアは機種のモノ CH ペアで、
**URX44 / URX44V は CH 1/2 と CH 3/4、URX22 は CH 1/2 のみ** (URX22 の CH 3/4 はステレオチャンネルで、
それ自体が 1 つのソースである)。プランはペアを、出力へ入る**通常の `patch` 結線 2 本** (各チャンネルから
1 本ずつ) として持ち、ペア専用のフィールドは持たない。したがって USB 出力が受けるのは結線 1 本か、
1 つのペアの 2 チャンネルである 2 本 (順序は問わない) で、それ以外の 2 本目と 3 本目は持たない
(`monoPairOnly`): キャンバスへのそのドロップは出力が持つ結線を置き換え、それを持つドキュメント
(ファイル・`?plan=` リンク) は読み込み時に拒否される。

- **書き込む値。** ソース選択は L と R の 2 半分を持つ。単独のソースは自身の L / R ポートを書き
  (単独のモノラルチャンネルは自身の入力スロット 1 つを両半分に書く)、ペアは結線の並び順に関わらず
  **L = primary (奇数) チャンネルのスロット、R = 相方のスロット** を書く。そのように制御リンク経由で
  書いたペアは、実機の画面にそのペア (`CH3/4`) として表示され、実機の画面で選んだペア (`CH 1/2`) は、同じ並び
  (L に primary のスロット、R に相方のスロット) で告知される。
  レーンを持つ結線はどちらの半分も書かない: 実機は持っている半分をそのまま保つ。それ以外の通常の結線の組は先頭の 1 本だけとして書く。
- **読み戻し。** L に primary のスロット、R に相方のスロットがあればペアの結線 2 本として読み、両半分が
  同じモノラルスロットならそのチャンネル 1 本として読む (プランが持っていた相方の結線は外す)。それ以外の
  組 — 逆順のペア、別々のペアに属する 2 チャンネル、片半分にチャンネル・もう片半分に Bus の片側、片半分
  だけ選択されもう片方が空 — は、ソースごとに 1 本の、自身が入る半分を名指すレーンを持つ結線として読む
  ([architecture.md](architecture.md) 「出力の L と R を別々に持つ」)。実機の一覧はこのどれも持たないが、
  どれも制御リンク経由で書くと受理されて保持される。URX44V の画面では、System 1.5.0.1 の USB MAIN C で、
  L が CH 4・R が CH 3 の組と、L が CH 2・R が CH 3 の組はソース欄が**空欄**になり、L が CH 3・R が空の組は
  `CH 3/4` と出た (CH 3 と CH 4 のペアと同じ表示)。どのノードも持たないポートを名指す半分は**未読**のまま
  残る: ノードはプラン自身の結線を保って未読バッジを付け、読み出しレポートがそのポートを名指しする。
- **ペアの Signal Type は USB 出力に及ばない。** ペアのリンクとリンク解除 (Signal Type
  STEREO / MONO × 2、「固定 (結線不可) の要素」参照) は USB 出力のソースを元のまま残し、リンク中も実機の
  一覧は各チャンネル単独の項目を持つ。したがってリンク遷移は USB 出力を書かず、リンク済みペアの片
  チャンネルが単独で USB 出力へ入ることもできる。キャンバス上では、リンク済みペアのチャンネルを描画すると
  ペアごと出力へ入る ([architecture.md](architecture.md))。

> 上の 3 項目は URX44V の System 1.3.1.0 で確認し、System 1.5.0.1 で確かめ直した。System 1.3.1.0 で画面を読んだのは
> 逆順のペアだけで、ほかの 2 つの組の画面は System 1.5.0.1 で読んだ。

### 7. DAW Rec Signal Assign (固定、ノード非表示)

- CH n OUT → USB DAW OUT n の **1 対 1 固定結線** (ブロックダイアグラムにソース選択 box は無い)
- ルーティングを変更できないため、**編集対象ノードとしては表現しない** (`USB DAW OUT` ノードは持たない)
- N = 10 (URX22) / 12 (URX44, URX44V)

### 8. SD Rec Signal Assign (`record`、トラックペア毎にソース 1 本、URX44 / URX44V のみ)

- microSD Rec は最大 **16 トラック** を **8 つのステレオトラックペア** (1/2, 3/4, … 15/16) として
  録音する。各ペアは録音ソースを **1 つ**選択する — **チャンネルペア** (CH 1/2 … CH 11/12)・
  **STEREO**・**MIX** Bus のいずれか (ブロックダイアグラム "SD Rec Signal Assign"・RECORDER メニュー
  = Track Count + ペア毎の Source 選択 + 読取専用レベルメーター)。制御リンクから書けば、どのトラックも実機の一覧に
  無い STREAMING と MONITOR 1 / 2 を受けて保持する。アプリの規則はこれらを受ける。
- **単一ソース選択** (`record`) であり加算 Send ではない: **ソース毎の level / pan / PRE-POST を
  持たない**。録音されるタップ位置はチャンネルの **Rec Point**。
- SD Rec ノード (`out.sdrec`) はヘッダーで、8 つのトラックペアスロット (`out.sdrec.t1` … `t8`) がその下に
  積み重なってぶら下がり、各スロットへソースを結線する。**Track Count** が有効ペア数を決める
  (それを超えるスロットは非表示)。microSD 再生は 2 トラック (ステレオ) で、入力ソース
  `microSD Playback` 1 個として表す。

> **ライブ制御**: トラック毎のソース割当は vd で読み書きする (トラック毎に port ref 1 個)。
> 実機はソースをペアごとではなく**トラックごと**に保存する: ペアの 2 トラックが 1 つのソースの L と R を順に
> 並べたものでない組 (トラック 1 が STEREO の L・トラック 2 が MIX 1 の R) も保持し、1 トラックへの書き込みは
> もう 1 トラックを動かさない。読み出しは 16 トラックを 1 本ずつ読み、そのようなペアを、ソースごとに 1 本の、
> 自身が入るトラックを名指すレーンを持つ結線として持つ。ここでもモノラルチャンネルは USB 出力と同じく
> チャンネルごとに持つ: 録音の一覧はペアを CH 1 で名指すが、トラックに入る CH 2 は CH 2 自身からのレーンで、
> L のトラックに CH 1・R のトラックに CH 2 のときだけが CH 1 からのペアの結線 1 本である。そのようなペアは
> どの書き込みもどちらのトラックにも送らない: 実機は持っているトラックをそのまま保つ
> ([architecture.md](architecture.md) 「出力の L と R を別々に持つ」)。
> **Track Count は readback のみで書き込まない** — 制御リンクから設定できるのは「2 トラック」だけで、
> そこから上げ直すこともできない ([known-issues.md](known-issues.md) 参照)。工場割当は
> トラック 1-12 = CH 1-12・トラック 13/14 = none・トラック 15/16 = STEREO・Track Count 16。

> **録音トラック数の根拠**: URX44V は microSD へ **最大16トラック録音 / 2トラック再生**
> (Yamaha 公式 URX44V 製品スペック)。URX44 も microSD 録音に対応する。
> DAW 録音は USB 経由で **1–12 が個別チャンネル**として扱える (実機確認済み)。

### 9. HDMI THRU (固定パススルー、ノード非表示、URX44V のみ)

- HDMI 入力 (Audio 2ch + Video) → HDMI THRU の **1 対 1 固定結線**。ソース選択を伴わないため、
  DAW Rec と同様に**編集対象ノードとして表現しない**。
- HDMI 入力自体はチャンネルの選択可能な入力ソースとして残る。

### 10. Ducker キーソース (`key`, 受け口 1 本)

- Ducker 1–4 Source ← CH 1–N OUT / STEREO OUT / MIX 1 OUT / MIX 2 OUT (サイドチェーンのトリガー選択)
- **チャンネルをキーにした場合、キーはそのチャンネルの CH OUT — ダイレクト出力と同じ Rec Point タップで、
  フェーダー・Ducker より前段** — なので、キー元チャンネルのフェーダー・ミュートはトリガーに影響しない。
  Bus キー (STEREO / MIX) はその Bus の OUT、すなわち**出力 insert FX の後**。ブロックダイアグラムは
  `STEREO OUT` / `MIX 1 OUT` / `MIX 2 OUT` のラベルを `INS FX` ブロックの外側に置いており、
  `DUCKER 1-4 SOURCE` ブロックはその名前を入力に取る。チャンネルをキーにしたワイヤー選択時にインスペクターが注記する。
- **ステレオのキーは検出前に MONO へ加算される — 平均でも大きい側の採用でもなく、和。**
  ブロックダイアグラムはステレオのソース (CH 5/6-11/12 OUT・STEREO OUT・MIX 1-2 OUT) と
  Ducker Source セレクトの間に `MONO` ブロックを置いており、このブロックは 2 つの側を足す。
  したがって相関のある素材では、ducker がしきい値と比べる値は**片チャンネル単体より 6 dB 上**に来る
  — センターに定位した音は、同じ音をハードパンしたときには掛からない ducker を掛ける。
  無相関の素材では**決まったオフセットが無い**: 片チャンネルのレベルに対してどこで掛かるかは
  定数ではなく素材で変わる ([channel-tuning.md](channel-tuning.md)「3 スロットに 4 レーン」参照)。
  MONO IN チャンネルだけがこのブロックを素通りする。
- 各 Ducker は 1 つのステレオチャンネルに搭載されるため、Ducker 1–4 は機種のステレオペアに順番に対応する: URX22 = CH 3/4・5/6・7/8・9/10、URX44 / URX44V = CH 5/6・7/8・9/10・11/12。盤面のノードラベルは単に `Ducker` とし、搭載先ペアは副題 (`CH 5/6 · Source`) に表示する。1–4 の序数はブロックダイアグラム上の列挙であり、ぶら下げ位置で搭載先 CH が分かるためノードには重ねて表示しない。
- 表示上、Ducker は独立した出力ではなく搭載先チャンネルに属するため、専用種別 `ducker` のノードとして対応ステレオチャンネルの真下にぶら下げて描く (配置・移動・非表示の挙動は [architecture.md](architecture.md) 参照)。
- Ducker の ON/OFF (`duckerOn`、工場出荷は OFF) がオフのときは、ミュートしたチャンネルと同じくノードを減光し `OFF` タグを付ける (バイパスを示す。ミュートではないため `MUTE` ではなく `OFF`)。
- Ducker はチャンネル主経路の **フェーダー後段** にあるため、STEREO 主経路と POST send はダック対象だが、**PRE (pre-fader) send はその手前でタップするためダックされない**。Ducker ON のチャンネルに PRE send がある場合、インスペクターが固定接続の注記の隣にその旨を表示する (盤面には表示せず情報過多を避ける)。

## 固定 (結線不可) の要素

- チャンネルストリップの処理順 (Ф → HPF → GATE → COMP → EQ → INS FX) は固定。
  チャンネルの **Rec Point** (録音 / ダイレクトアウトのタップ) はこのチェーン上の段を選ぶ:
  MONO IN は PRE GATE / PRE COMP / PRE EQ / PRE INS FX / PRE FADER、ST IN (EQ のみ) は
  PRE EQ / PRE FADER。既定は PRE FADER。配線ではなくチャンネルごとのパラメーターとして保持する。
  SSMCS モードでは選択肢から PRE EQ が外れ (モーフィング処理に独立した EQ 段がないため)、
  PRE EQ 選択中に SSMCS へ切り替えるとタップは PRE COMP へ移る (実機挙動。プランナーも同じ動作)。
  書込はチャンネル自身の一覧にある段だけを送る (`core/control/params.ts` の `recPointOptionsFor`。
  インスペクターのメニューとセルフテストの掃引も同じものを使う): 一覧に無い段は PRE FADER、SSMCS モードの
  PRE EQ は PRE COMP として送り、そうした段を持つ文書を読み込むとそこで開いて報告する。
  - **USB MAIN / SUB・MAIN / LINE・MONITOR・microSD Rec へのチャンネルダイレクトアウトはこの Rec Point で
    タップする** (= フェーダー・Ducker より前段)。MONITOR・MAIN OUT・LINE OUT では URX44V と URX22 で測った: チャンネルのフェーダーを
    −∞ にし ON を切っても、出力はそのチャンネルを運び、レベルは Rec Point の段に従う (PRE GATE では閉じたゲートの
    前から出て、PRE COMP では無音)。フェーダー / Ducker を通した信号をこれらの出力へ送るには
    STEREO / MIX Bus を経由する必要がある (Bus は Ducker 後段)。プランナーはこれを注記で示す
    (`core/routing.ts` の `directOutTarget`): チャンネルのダイレクトアウト結線には Rec Point タップである旨を
    表示し、**Ducker が ON のチャンネルが microSD Rec 以外のダイレクトアウトへ結線されている場合はインスペクター
    上部に警告**を出す (`duckerBypassWarnings`)。microSD Rec はドライ収録が正当な
    ため警告対象外で、Rec Point で段を選べる旨の中立な注記に留める。キャンバス 上、これらの経路は右端の
    出力ではなく**チャンネル上辺の専用 Rec Point タップジャック**から出るため、迂回が図からも読み取れる。
    詳細は `architecture.md` の「Rec Point タップジャック」節を参照。
- MONO IN は **COMP/EQ Type** (CH SETTING) で COMP→EQ と **SSMCS** (Sweet Spot Morphing Channel Strip)
  を排他に切り替える。SSMCS は COMP / 4-band EQ を専用のモーフィング処理に置き換える:
  **Sweet Spot Data** プリセット (汎用 6 + アーティスト/用途 28 = 34) を 1 つ選び、**Comp Drive** /
  **Morphing** / **Out Gain** で追い込む。内部のコンプは Attack / Release / Ratio / Knee と
  サイドチェインフィルター (Q / Freq / Gain) を持ち、EQ は **3 バンド (Low シェルフ / Mid ピーキング /
  High シェルフ)** で 4-band PEQ とは別物。ST IN は SSMCS を持たない (常に EQ のみ)。
  インスペクターは Type に応じて COMP/EQ セクションを SSMCS セクションへ差し替え、SSMCS Main
  セクションは GATE と COMP の間に置く。SSMCS と COMP→EQ は実機上で別バンクで切替をまたいで保持
  されないため、Type 切替時は切替先バンクを工場初期へリロードする (実機と一致 — 切替元の編集は失われ、
  バンクへの再入は常に工場初期から始まる): SSMCS は COMP/EQ を ON にし全値を実機初期値にリセット、
  COMP→EQ は COMP OFF / EQ ON に戻し comp / 4-band EQ / EQ 1-knob を工場値へリロードする。GATE は
  Type 非依存で不変。SSMCS の初期値は実機 MONO IN の SSMCS バンク (既定 "01 Basic" プリセット適用) を
  読み取った値。
- 各 EQ (入力チャンネル + 出力 STEREO / MIX Bus) は **1-knob** モードを持ち、1 つのノブで 4-band PEQ
  全体を駆動する: **on/off**・プリセット **type**・**level** (エフェクト深度 0–100 %)。type は共有
  プリセットで、**mono・stereo・MIX・STEREO の EQ に共通の 3 種** — Intensity / Vocal / Loudness。
  実機の MONO IN 用 EQ 画面 (URX44V で読んだ) と STEREO 用 EQ 画面がこの 3 つを出し、mono CH1・stereo CH5/6・
  MIX1・STEREO マスターでどの型の書き込みも受理され、TYPE 書き込みはその型の中立点へ level を初期化する。1-knob ON 中に Vocal か Loudness を書くと各バンドの ON も書き換わる (Loudness は 4 バンドとも ON、Vocal は LOW を OFF・残り 3 つを ON)。1-knob ON 時は実機がノブから 4-band PEQ を
  再計算するため、ツールはバンド値を**書き込まない** (実機駆動)。EQ 調整画面はバンドの行を見えないまま
  予約し、書込みもバンドコマンドをスキップする。
  Intensity では、level は**ベースカーブ** (実機が、効いているバンドとは別にバンドごとに持つゲイン) を
  拡大縮小する: 各バンドの効いているゲインは、ベースのゲイン × level / 50 を 0.1 dB に丸め、±18 dB に収めた値になる。
  実機がベースからバンドを計算するのは、level が変わったときだけで、持っている値と同じ level を書いても何も
  動かない。1-knob が ON になったときと、type に Intensity が書かれたときには、実機はベースを効いているゲインで
  置き換える。ベースのゲインは mono・stereo・MIX・STEREO の EQ で制御リンクからの書き込みを受け付け、1 つ書いても
  ほかは動かない。ただし MIX では、もう一方の側の同じゲインも動く (URX44V と URX22・System 1.5.0.1 で確認。上の計算は URX44V の mono の CH3 と URX22 の mono の CH1 で確認。URX44 では確認していない)。ツールは 1-knob が Intensity で
  ON の間だけこれを書き、type の後・level の前に送り、level が変わるよう、level の直前に隣の値の level を書く。
- System ファームウェア V1.5 からは、出力 Bus — STEREO・MIX 1・MIX 2。公式のブロックダイアグラム (D0 版) が
  GEQ のブロックを付けた Bus — が **EQ Type** を選ぶ: 上の 4band PEQ か、**Flex12GEQ** (20 Hz〜20 kHz の
  1/3 オクターブの 31 バンドのグラフィック EQ)。Bus の左右がそれぞれ [GEQ] のスイッチ・GEQ Limit
  (±15 dB・±12 dB・±6 dB・−24〜0 dB)・バンドを持ち、GEQ Link が片側をもう片側へ写す (L → R か R → L)。
  実機の画面で 0 dB から動かせるのは、片側につき 12 バンドまで。実機で Bus の EQ Type を切り替えると、どちらの
  向きでも、その EQ と左右の [GEQ] が ON になり、EQ 1-knob の元になるカーブが平らになり、MIX では GEQ Link が切に
  なる (URX44V・System 1.5.0.1 で確認)。制御リンクから EQ Type を書いたときも、どちらの向きでも同じになる
  (URX44V・System 1.5.0.1 で、STEREO・MIX 1・MIX 2 を確認)。実機での切り替えは、その Bus の 4band PEQ (各バンドの ON、LOW と HIGH の
  フィルターの種類、Q、周波数、ゲイン) と EQ 1-knob の type・level も工場出荷時の値 (バンドはすべて ON。Shelving。Q 0.71。
  125 Hz・1 kHz・4 kHz・10 kHz。0 dB。Intensity・level 0) に戻す。MIX では左右の両方を戻す。EQ 1-knob が ON のまま
  Flex12GEQ へ切り替えると、EQ 1-knob も OFF になる。制御リンクから Flex12GEQ へ切り替える書き込みも、同じ値を戻す。
  制御リンクから 4band PEQ へ戻す書き込みは、どれも戻さない。(EQ 1-knob が OFF のときに確かめた: URX44V・System 1.5.0.1
  では、実機での切り替えを STEREO と MIX 1 は両方の向きで、MIX 2 は Flex12GEQ への向きで、制御リンクからの Flex12GEQ への
  切り替えを STEREO と MIX 1 で。URX22・System 1.5.0.1 では、実機での Flex12GEQ への切り替えを STEREO と MIX 1 で。
  EQ 1-knob が ON のとき — URX44V の STEREO を実機と制御リンクから、MIX 1 を実機で、どれも Flex12GEQ へ切り替えたとき — は、
  各バンドの ON と HIGH のフィルターの種類が切り替えの前から工場出荷時の値だったので、これらが戻るかは確かめていない。)
  ツール自身の切り替えも、実機での切り替えと同じことを、どちらの向きでもする。EQ と左右の [GEQ] を ON にし、MIX では
  GEQ Link を切にし、4band PEQ と EQ 1-knob を同じ工場出荷時の値に戻す。そのため計画は、実機で切り替えたときの実機と
  同じ値になる。4band PEQ へ戻したときに計画に入る工場出荷時の値は、ほかの編集と同じように実機へ送る。
  入力チャンネルは GEQ を持たない。Flex12GEQ が動くのは 48 kHz 以下
  (「サンプルレート依存の制約」)。制御リンクがそのうち何を書けるかは [known-issues.md](known-issues.md) にある。
- モノ CH とステレオ CH の構成は固定 (機種で本数のみ変化)。MONO IN ペア (CH1/2, CH3/4) は
  **Signal Type** (CH SETTING) を持つ: STEREO は隣接 2 ch をリンク、MONO × 2 は独立 (既定)。
  ツールは 2 ノードを維持しフラグをペアの primary (奇数 ch) に保持する (1 ノードに統合しない)。
  リンク時はペア間に ♥ タイを描く。STEREO は **PAN / BAL** モードを追加し、**STEREO 化時は実機と同じく
  BAL で入る**。モード切替時・STEREO 化時・STEREO 解除時に、ペア両 ch の**全 bus send**
  (STEREO / MIX 1–2 / FX 1–2) の pan を、実機が同じ遷移で動かすのと同様に初期化する (各 ch の CH PAN は
  STEREO への固定 Send の pan なので一緒に動く): PAN は奇数 ch を左 (L63 = −63)・偶数 ch を右
  (R63 = +63) にハードパン、BAL と STEREO 解除は両方中央 (C = 0) にし、Send pan はネイティブのステレオ ch
  同様 BALANCE 表示になる (GRAPH/CONSOLE 双方で同一表示)。
  **リンク済みペアはモードに関わらず 1 組の値を持つ**: 片 ch への編集はもう一方へ自動ミラーされる
  (下記の位相反転を除くノードパラメーター + 各 Send の LEVEL/PRE-POST/ON)。実機がそうするためである:
  PAN モードで片メンバーの Gate Threshold・Gate ON・Comp Threshold・HPF 周波数・CH フェーダー・CH ON・
  STEREO アサイン ON・MIX Send レベル・MIX Send ON・MIX Send PRE-POST を書くと、もう一方の同じ値も動く。
  **モードが決めるのは pan である**。BAL では pan はペア共有のバランス 1 値なので両 ch で一致し
  (上記の初期化が中央を起点として与える)、他と同様にミラーされる。PAN では各 ch が自分の CH PAN と
  Send pan を保持し、片メンバーへ書いてももう一方は遷移が置いた位置に留まる。Signal Type / PAN-BAL
  フラグは primary のみ保持。**ヘッドアンプは各メンバー自身の値である — A.Gain・Clip Safe・位相反転・
  +48V・Hi-Z の 5 つ**: リンク中に片メンバーへ書いても BAL でも PAN でも相方の同じ値は動かず、未リンクの
  ペアを**リンクしたときも** secondary の入力段は primary からコピーされず両者が自分の値を保つ。
  位相反転はチャンネルのもので、アプリのミラーは相方の値のまま残す。残る 4 つは各メンバーが
  読むジャックのもの (§1) でペアのノードパラメーターの外にあり、ミラーは届かず、リンク遷移でも書かない —
  別々のジャックに繋いだペアは 2 つのプリアンプを保つ。メーターも Signal Type に応答する — 実機のチャンネル調整画面は
  どちらのモードでもこのペアを 1 チャンネルとして測る ([channel-tuning.md](channel-tuning.md))。
- **STEREO のペアが Insert FX に持てるのは Compander だけ**。ユーザーガイドのエフェクトリストで
  STEREO のチャンネルペアへのインサートを認めているチャンネルエフェクトは COMPANDER-H /
  COMPANDER-S のみ (ペアに挿すとステレオ動作になる) で、GUITAR AMP CLASSICS 4 種と PITCH FIX は
  「Signal Type が STEREO の場合は使用できません」。ツールはリンク中、ペア両メンバーの Insert FX
  メニューでこの 5 つをロックする (どちらのペアでも、ペアを持つ全機種で — エフェクトリストはこれを
  **エフェクトごと**に述べて機種名を 1 つも挙げておらず、そのガイドは 3 機種共通で、URX22 も他と同じく
  MONO IN と Signal Type を持つ)。Signal Type の遷移自体が
  ペアの保持していたエフェクトを**どちらの向きでも**クリアするので、Compander を持ったまま STEREO を
  解除すると解除される。これはレートではなくエフェクト個別の規則で、下記のレート上限を先に判定する
  ため、全上限を超えたレートではリンク中でもレートを理由として報告する。
- **全チャンネル/FX チャンネルの Send (STEREO 主経路 + MIX 1–2 / FX 1–2 Send)、および MIX 1/2 → STEREO の
  TO ST は固定**。常時結線され初期接続済みで表示し、削除不可。上記の要素と異なり LEVEL/PAN/PRE-POST/ON
  (SEND_ON、TO ST は ON/OFF のみ) を編集できるため、(表示ノード間の) 配線として描画する。固定なのは経路のみで、
  レベル・ON/OFF は調整できる。off (ON=OFF) / -∞ の Send は盤面で減光表示する (§2)。
- MONITOR 1 / 2 は出力 **ON/OFF** (実機 MONITOR 画面の [ON] ボタン、工場 ON) を持ち、MONITOR ノードと
  コンソールの MONITOR ストリップの**スクリブル電源 LED** で切り替える (MONITOR ストリップは → STEREO send を
  持たないため MUTE チップは無い)。
- PHONES 1/2/front は MONITOR Bus への 1 対 1 固定結線 (ソース選択なし、ノード非表示)。PHONES は
  対応する MONITOR Bus と同一信号だが独立した **PHONES Level** (単位なしの 0.0 … 10.0 スケール、
  モニターフェーダーとは別) を持ち、MONITOR 1 / 2 ノードで編集する (PHONES 1 ↔ MONITOR 1、
  PHONES 2 ↔ MONITOR 2)。
- CUE Bus (ソロ/モニター割り込み) は **プランに含めない**: ルーティングが電源 OFF で削除され、
  保存する計画として永続的な割当を保持できないため。どのストリップを CUE しているかはライブ同期の
  セッションの状態としてプランの外に持ち (architecture.md「アプリがモデル化するもの・実機に任せるもの」の
  「CUE」)、盤面にもこの Bus のノードは描かない。
- **モデルを編集するときは、受け口ごとに、選べるソースの数を数える。** 選べるソースが 1 本しか無い受け口は、
  上の 1 対 1 の固定結線にあたり、編集ノードにしない。

## サンプルレート依存の制約

| 制約 | 条件 |
| --- | --- |
| すべての INS FX 利用不可 | サンプルレート 96 kHz 超 |
| Pitch Fix (INS FX) 利用不可 | サンプルレート 48 kHz 超 (88.2 / 96 kHz。ユーザーガイドの Effect list) |
| ステレオ ch (CH 5/6–11/12) の EQ 利用不可 | サンプルレート 176.4 / 192 kHz |
| FX2 利用不可 | サンプルレート 96 kHz 超 |

> これらは **警告** として表示し (インスペクターの注記 + 該当ノードの減光・破線表示)、結線自体の
> 禁止には用いない — 実機もレートを変えても結線を残すので、この挙動と整合する。サンプルレートは計画ごとに設定し、計画 JSON に保存する。

2 つの設定は、実機でもツールでも警告にとどまらない。INS FX は、そのエフェクトのレートの上限を超えると外れる
(実機はそのチャンネルや Bus を No Effect にする)。出力 Bus の Flex12GEQ (System ファームウェア V1.5。ブロック
ダイアグラムの注記) は、48 kHz を超えると 4band PEQ に戻り、GEQ の全バンドが 0 dB になる。どちらも、レートを
下げても戻らない。ツールも、計画のレートが上がったとき (アプリで上げたときと、本体の高いレートで書き込んだとき)
に計画を同じように変え、何を外したかを知らせる。48 kHz を超えるレートの計画を開いたときは、Flex12GEQ の値を
保ったまま、レートが 48 kHz 以下になるまで読み取り専用にする。
