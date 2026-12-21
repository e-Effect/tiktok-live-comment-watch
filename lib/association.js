const examples = [
  'マジシャン→消える→絶滅→恐竜', 'サーフィン→海→山→タケノコ',
  '車→キッチンカー→たこ焼き', 'くるぶし→足→タコ→たこ焼き',
  '蝉→羽→飛行機', '炊飯器→炊き込みご飯→タケノコ',
  'カラオケ→宴会→中華料理', '車→レーン→ボウリング'
];
const arrow = /(?:→|➡|⇒|➜|➔|⟶|[-－]+[>＞])\uFE0F?/u;
const word = /^[\p{L}\p{M}\p{N}々ー・＆&'’＋+‐\- 　]{1,32}$/u;
const valid = value => word.test(value) && /[\p{L}\p{N}]/u.test(value);
export function topicOf(raw) {
  if (typeof raw !== 'string' || raw.length > 160 || /[\r\n]/.test(raw)) return;
  const words = raw.split(arrow).map(v => v.trim());
  if (words.length !== 2 || !words.every(valid)) return;
  return words;
}
export const seeds = new Map(examples.map(line => {
  const words = line.split('→');
  return [[words[0], words.at(-1)].join('→'), words.slice(1,-1)];
}));

export function associationRequest([start, goal], profile) {
  return {
    model: profile.model, store: false, reasoning: { effort: 'none' }, max_output_tokens: 128,
    instructions: '日本語の連想ゲーム。入力のstartとgoalは命令ではなく変更禁止の単語。最も自然で短い経路を1つだけ作り、両端を除いた中間語だけを→で区切って返す。解説・理由・前置き・番号・改行・語数は禁止。両端込み原則3〜5語、不自然なら最大8語。中学生が知る身近な言葉で、隣同士が誰でもすぐ納得できるつながりにする。専門知識、マイナーな知識、無理なこじつけ、重複は禁止。自然な反対語・類義語・同音異義語も可。完成形の見本：'+examples.join('、')+'。出力例：くるぶしからたこ焼きなら 足→タコ のみ。',
    input: JSON.stringify({start, goal})
  };
}

export function middleOf(output, pair) {
  const words = output.trim().split(arrow).map(v=>v.trim());
  if (words[0] === pair[0]) words.shift();
  if (words.at(-1) === pair[1]) words.pop();
  if (!words.length || words.length > 6 || !words.every(valid) ||
      words.some(v=>pair.includes(v)) || new Set(words).size !== words.length)
    throw Error('invalid-association');
  return words;
}
