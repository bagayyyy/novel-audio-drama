// 性别是选角的第一道关：profile 同时管性别和年龄，一旦判错，
// 候选音色、确认表和剧本里的代词会一起错。这里把性别单独拿出来，
// 并提供「按性别给候选音色」「按音色名反推性别」「按原文代词取证」三件事。

export const genders = ['male', 'female', 'unknown'];

export function genderLabel(gender) {
  return gender === 'male' ? '男' : gender === 'female' ? '女' : '未知';
}

// profile 里隐含的性别。narrator 与 other 不表态。
export function profileGender(profile) {
  if (profile === 'young_male' || profile === 'mature_male') return 'male';
  if (profile === 'young_female' || profile === 'mature_female') return 'female';
  return 'unknown';
}

// 已知性别后，把 profile 修正成同性别、同年龄段。narrator 不动。
export function alignProfile(profile, gender) {
  if (gender !== 'male' && gender !== 'female') return profile;
  if (profile === 'narrator' || profileGender(profile) === gender) return profile;
  const mature = profile === 'mature_male' || profile === 'mature_female';
  return (mature ? 'mature_' : 'young_') + gender;
}

// 候选音色：性别明确时按性别给（不再受 profile 影响），否则退回 profile 预设。
const genderPresets = {
  male: ['male-qn-qingse', 'male-qn-daxuesheng', 'male-qn-qingse-jingpin', 'male-qn-badao', 'male-qn-jingying-jingpin'],
  female: ['female-shaonv', 'female-tianmei', 'female-shaonv-jingpin', 'female-chengshu', 'female-yujie'],
};

export function presetOptions(person, presets) {
  if (person.profile === 'narrator') return presets.narrator;
  if (person.gender === 'male' || person.gender === 'female') return genderPresets[person.gender];
  return presets[person.profile] ?? presets.other;
}

// 音色 ID 的性别线索。系统音色看 male- / female- 前缀；
// 自定义音色看名字里的词，认不出来就返回 unknown（宁可放过也不误判）。
const femaleTokens = ['girl', 'lady', 'women', 'woman', 'antie', 'bestie', 'sister', 'queen', 'princess', 'madam', 'miss'];
const maleTokens = ['male', 'gentleman', 'boy', 'youth', 'elder', 'uncle', 'king', 'prince', 'guy', 'dude'];

export function voiceGenderHint(voiceId) {
  const id = String(voiceId ?? '').toLowerCase();
  if (!id) return 'unknown';
  if (id.startsWith('female-')) return 'female';
  if (id.startsWith('male-')) return 'male';
  const female = femaleTokens.some((token) => id.includes(token));
  const male = maleTokens.some((token) => id.replace(/female/g, '').includes(token));
  if (female === male) return 'unknown';
  return female ? 'female' : 'male';
}

// 角色性别与音色性别明显相反时返回音色性别，否则 null。
export function genderConflict(person, voiceId) {
  const gender = person?.gender;
  if (gender !== 'male' && gender !== 'female') return null;
  const hint = voiceGenderHint(voiceId);
  return hint !== 'unknown' && hint !== gender ? hint : null;
}

// 原文取证：统计角色名（或别名）前后窗口里的他/她与性别词。
// 只是辅助信号，噪声不小，所以连同样本一起交给人看。
const femaleWords = ['女生', '女性', '女人', '女子', '少女', '女孩', '姑娘', '奶奶', '母亲', '妈妈', '女仆', '小姐', '太太', '夫人', '女士',
  '大妈', '女王', '公主', '千金', '大小姐', '女同学', '女学生', '女朋友', '妹妹', '姐姐', '阿姨', '老太太', '老奶奶', '女孩子'];
const maleWords = ['男生', '男性', '男人', '男子', '少年', '男孩', '小伙', '爷爷', '父亲', '爸爸', '男仆', '少爷', '大叔', '国王', '王子',
  '男同学', '男学生', '男朋友', '哥哥', '弟弟', '老头', '老爷爷', '男孩子'];

export function pronounEvidence(text, names, window = 36) {
  const tally = { male: 0, female: 0 };
  const samples = [];
  for (const name of names) {
    if (!name || name.length < 2) continue;
    let from = 0;
    for (;;) {
      const at = text.indexOf(name, from);
      if (at < 0) break;
      from = at + name.length;
      const after = text.slice(at + name.length, at + name.length + window);
      const before = text.slice(Math.max(0, at - 10), at);
      const scope = before + name + after;
      let male = 0;
      let female = 0;
      for (const word of femaleWords) if (scope.includes(word)) female += 1;
      for (const word of maleWords) if (scope.includes(word)) male += 1;
      const he = (after.match(/他/g) ?? []).length;
      const she = (after.match(/她/g) ?? []).length;
      male += he;
      female += she;
      if (!male && !female) continue;
      tally.male += male;
      tally.female += female;
      if (samples.length < 4) samples.push({ name, snippet: scope.replace(/\s+/g, ' ').slice(0, 60) });
    }
  }
  return { ...tally, samples };
}

// 姓名或简介首句里的性别词：无名角色没有代词可查，只能靠这个。
export function genderFromWording(name, description) {
  const head = String(name ?? '') + '。' + String(description ?? '').split(/[。！？；\n]/)[0];
  const hasFemale = head.includes('女');
  const hasMale = head.includes('男');
  if (hasFemale !== hasMale) return hasFemale ? 'female' : 'male';
  const female = femaleWords.some((word) => head.includes(word));
  const male = maleWords.some((word) => head.includes(word));
  if (female !== male) return female ? 'female' : 'male';
  return 'unknown';
}

// 综合取证：网页证据优先，其次人工指定，再看原文代词，最后才看措辞。
export function decideGender({ web, manual, evidence, wording }) {
  if (web === 'male' || web === 'female') return { gender: web, source: 'web' };
  if (manual === 'male' || manual === 'female') return { gender: manual, source: 'manual' };
  if (evidence) {
    const { male, female } = evidence;
    if (male >= 3 && male >= female * 4) return { gender: 'male', source: 'novel' };
    if (female >= 3 && female >= male * 4) return { gender: 'female', source: 'novel' };
  }
  if (wording === 'male' || wording === 'female') return { gender: wording, source: 'wording' };
  return { gender: 'unknown', source: 'none' };
}
