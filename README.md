# 小说转普通话广播剧

把小说做成中文广播剧：先分段通读建档，再逐集改写剧本，人工确认声线后合成配音、混音并输出字幕。命令行直接读取 UTF-8 TXT 或 Markdown，EPUB 可先用配套脚本提取成 TXT。

- 文本模型与语音模型都走 MiniMax（文本也可以换成 DeepSeek），配音用 MiniMax 语音合成。
- 流程里有两个人工关口：**声线确认**（每个新角色试听后由你确认音色）和**剧本核查**（自动生成核查包，确认无误再渲染）。
- `plan`、`run` 和 `cast-delta` 可能产生文本模型费用。`preview`、`render`、`voice-test`、`design-voice` 和 `clone-voice` 可能产生语音费用，需要显式添加 `--confirm-charge`。`exp/render_queue.sh` 会批量启动付费渲染。
- 仓库附有短篇演示文本。将实际项目的密钥、原文、素材和产出分别存入 `.env`、`input/`、`assets/` 和 `output/`，这些路径已在 `.gitignore` 中配置。

按原文顺序完成分段通读，再把指定章节写成中文广播剧。每集剧本完成后，程序按实际台词输出出场角色清单。由用户逐个确认新角色的声线，已确认的角色在续章沿用原音色。

## 准备环境

需要 Node.js 22.9 或更新版本，正式混音时需要可在 PATH 中找到的 FFmpeg 和 FFprobe。在项目目录打开 PowerShell。

```powershell
node drama.mjs doctor
Copy-Item .env.example .env
notepad .env
```

把文本或语音密钥填进本地配置。MiniMax 中国站使用 `MINIMAX_REGION=cn`，国际站使用 `global`。独立语音密钥可以填进 `MINIMAX_SPEECH_API_KEY`。选择 DeepSeek 时先设置 `DEEPSEEK_API_KEY`。

密钥也可以不写进 `.env`：程序先读环境变量；读不到时，只有设置了 `DSH_CREDENTIALS_FILE` 才会从那个 YAML 文件里取 `MINIMAX_CN_API_KEY` / `MINIMAX_GLOBAL_API_KEY`，不设置就完全不读任何凭据文件。用 `node drama.mjs doctor` 可以看到当前用的是哪一路。

## 通读与写剧本

把原文存成 UTF-8 TXT 或 Markdown，用文件名标记顺序。通过 `--book` 指定全书目录或 TXT，程序按章节顺序阅读，每次最多读 8000 字的一段正文，并保存带原文位置的剧情和角色档案。编剧每次改编约 1600 字，参考相邻原文、已发生的剧情和相关角色。只有一个原文文件时，直接把它作为 `run` 的输入即可。`--notes` 可传入人名译法和改编要求。

遇到上下文超限、输出截断或多次返回无法解析的正文时，程序可将当前片段再切小。重跑原命令会复用已保存的通读和剧本结果。已有旧版档案的项目用完整原文运行 `plan` 即可升级。如果更换通读模型或修改了改编要求，用完整原文加 `--refresh-plan` 重建档案。

```powershell
node drama.mjs run input/novel/001.txt --book input/novel --project output/制作项目 --out output/第一集
```

可以先通读整本原文、再试写首章前 3 个片段，确认改编方向后去掉 `--limit 3` 生成完整首章。`--notes` 是改编要求（口语化程度、旁白人称、禁用词等），`--cast` 是可选的人物表种子（带 `description` / `delivery` / `voice_candidates` 的角色设定，用来引导声线候选）。

```powershell
$novel = 'input/我的小说/input/novel'
$project = 'output/我的小说'
node drama.mjs run "$novel/001.txt" --book $novel --project $project --out "$project/第一集" --notes "$project/改编要求.md" --cast "$project/cast-建议.json" --title "我的小说 第一集" --limit 3
```

通读和编剧默认用 MiniMax，可以分别通过 `--reader deepseek` 和 `--writer deepseek` 切换，也可以用 `--provider deepseek` 同时切换。长期配置可写入 `READER_PROVIDER` 和 `WRITER_PROVIDER`，共同默认值由 `TEXT_PROVIDER` 提供。配音继续使用 MiniMax。对 MiniMax M3.1 Flash，文本请求使用低思考档。

`run` 输出 `script.md`、`episode.json` 和 `voice-review.md`。出场角色清单包括角色 ID、别名、口吻、台词数和示例台词。旁白候选为男声 `male-qn-jingying`，合成时采用平静情绪。对白按场景表现紧张、惊讶、喜悦等情绪。同一角色的情绪变化使用同一音色。也可以用 `plan` 单独建立通读档案。

新章节可作为文件或目录加入原制作项目，程序会先结合已有情节通读新增原文，再写新剧本。上一份原文可在末尾追加。早期版本未记录原文长度，续写时请将新增正文放进新文件。

```powershell
node drama.mjs run input/novel/003.txt --update --project output/制作项目 --out output/第三集
```

## 确认声线与生成音频

先将剧本和出场角色清单交给用户。用户可以选现成音色，也可以指定声线描述或提供音色克隆样本。设计、克隆、试听和正式配音分别按本次授权执行。带 `--confirm-charge` 的命令可能调用付费接口。通过设计或克隆取得的音色 ID 可在用户定稿后用本地命令记录。

```powershell
node drama.mjs approve-voice output/第一集/episode.json --role narrator --voice-id male-qn-jingying
```

声线确认记录保存音色 ID、语速、音高、演绎风格、语音模型和服务地区。旁白若使用自定义男声，用户确认后可加 `--male-voice`。早期角色表可作声线参考，仍通过 `approve-voice` 登记用户选定的音色。用 `node drama.mjs --help` 查看设计、克隆和试听命令。

### 角色性别与声线冲突

角色表新增 `gender`（`male` / `female` / `unknown`）。通读提示词要求先按原文的「他 / 她 / 男人 / 女人」判断性别，再选 `profile`；候选音色也按性别优先分组（逻辑在 `lib/cast-gender.mjs`）。确认声线时，角色性别与音色性别相反会直接报错；确实要这样配时加 `--allow-gender-mismatch`，覆盖记录写进 `voice-approvals.json` 的 `gender_overrides`。渲染前的 `confirmedCast` 会再检查一次：性别与已确认音色冲突、又没有覆盖记录的角色会阻止渲染。`voice-review.md` 与 `人物表.md` 都带性别列。

换音色前可以先试听一句（付费，需 `--confirm-charge`）。同一角色试听多个音色时给每个音色单独的 `--out`，否则文件会互相覆盖。

```powershell
node drama.mjs voice-test output/第一集/episode.json --role ren --voice-id male-qn-jingying-jingpin --preview-text "我在车站入口捡到了钥匙。是这把吗？" --out output/第一集/声线试听/male-qn-jingying-jingpin --confirm-charge
```

### 去 AI 感的四个旋钮

合成结果听起来像机器朗读，通常来自四层。按影响从大到小：

1. **台词文本层**：改编提示词要求写成口语而不是书面语——句子长短交错、用"呢、吧、啊、嗯"这类虚词、允许省略主语、停顿用逗号和省略号表达。台词里还能写 MiniMax 语气词标签 `(breath)` `(sighs)` `(laughs)` `(chuckle)` `(emm)` 等，以及 `<#0.4#>` 停顿标记。
2. **语音模型**：示例配置使用 `speech-2.8-turbo`。可用 `MINIMAX_SPEECH_MODEL=speech-2.8-hd` 切换到 HD，未设置时程序也会使用 HD。情绪用 `auto` 时不要传 `emotion` 参数，交给模型自己判断比强制 `calm` 更有生气。`approve-voice --emotion` 可以给某个角色钉死情绪（`calm / fluent / happy / sad / angry / fearful / disgusted / surprised`），旁白默认 `calm`，改成 `fluent` 会更像随口讲出来的。
3. **演绎风格**：`--delivery` 选 `平淡 / 沉稳 / 温和 / 亲切 / 轻快 / 紧张 / 沙哑`，映射到 MiniMax 的 `voice_modify`（音高、柔和度、音色），削掉过亮的硬边。角色表里写 `"delivery": "平淡"` 同样生效。
4. **文本归一化**：默认开 `text_normalization_mode=quality`，数字和符号读得更自然，代价是略增延迟。带语气词标签和停顿标记的台词同样走 quality，不会因此降级。

混音时旁白单独降两成多增益，听感上退在角色后面，不会抢戏。

```powershell
node drama.mjs approve-voice output/第一集/episode.json --role narrator --voice-id "Chinese (Mandarin)_Reliable_Executive" --speed 0.92 --pitch=-1 --delivery 平淡
```

本集出场角色均确认、用户同意正式配音后才进入渲染。成品包含 MP3、SRT 字幕和时间轴。改动一句时，其余台词可复用同一输出目录中的缓存。

```powershell
node drama.mjs render output/第一集/episode.json --out output/第一集 --confirm-charge
```

预设音色样片使用内置原创场景和四句台词，只影响样片目录。每次新合成都需要授权，重复使用同一目录会读取已有台词缓存。

```powershell
node drama.mjs preview --out output/样片 --confirm-charge
```

## 整本小说的流水线

一本新小说从原文到成品，推荐走五阶段流程：分集 → 全书建档（`plan`）→ 逐集改写（`run`）→ 人工核查关口（`exp/audit_book.mjs` + `exp/build_review_pack.mjs`）→ 逐集渲染（`render`）。这里只列新增的三条命令。

先按原文章节把长文切成集，每集 2.5 万字左右（音频约 42 分钟）。切分是纯文本处理，不调用模型：

```powershell
node drama.mjs split input/某书/novel.txt --out input/某书/input/episodes --max-chars 25000
```

产出 `001.txt…N.txt` 加一份 `分集清单.md`，先看一眼分集边界再往下走。全书只做一次通读建档，产出 `novel.json` 与 `cast.json`，之后每集改编都复用它：

```powershell
node drama.mjs plan input/某书/input/episodes --project output/某书/制作项目
```

改编阶段不允许凭空新增角色，所以每集单独跑一条增量，把本集新出现或需要修订的人物写进 `cast-delta.json`：

```powershell
node drama.mjs cast-delta output/某书/第一集/episode.json --project output/某书/制作项目
```

全书改写结束后，串行合并一次增量，更新角色表并同步回各集：

```powershell
node drama.mjs cast-merge output/某书 --project output/某书/制作项目
```

合并只报告冲突（同名不同 ID、ID 已被占用、修订对象不存在），不会自己决定。有通读档案时，`run` 不再占用制作项目锁，因此多集可以同时改写；`cast-merge` 仍要单独跑。

人工核查阶段用两个脚本生成检查材料和质检报告：

```powershell
node exp/audit_book.mjs output/某书 --source input/某书/input/episodes
node exp/build_review_pack.mjs output/某书 --title "某书"
```

## 剧本质检与人物表维护

下面的质检命令在本地运行。常用顺序：先体检 → 对齐原文 → 修归属 → 复查性别冲突。

```powershell
# 渲染前体检：场数、句数、字数、说话人分布、声线确认与 book 是否对齐、缓存与锁状态
node exp/episode_stats.mjs output/某书/第一集/episode.json output/某书/制作项目/voice-approvals.json

# 逐句对齐回原文，判定「引号内对白 / 引号外叙述」，标出说话人归属可疑的句子
node exp/align_script.mjs output/某书/第一集/episode.json input/某书/input/novel/001.txt --json output/某书/第一集/align.json

# 把高置信度的「叙述被分给角色」改归旁白（先试跑；加 --write 才落盘，并写 episode.before-fix.json）
node exp/fix_attribution.mjs output/某书/第一集/episode.json output/某书/第一集/align.json
node exp/fix_attribution.mjs output/某书/第一集/episode.json output/某书/第一集/align.json --write

# 看边界句的原文上下文，决定是否手工处理
node exp/borderline_context.mjs output/某书/第一集/align.json --min-coverage 0 --max-dialogue 1 --flag dialogue-to-narrator,mixed

# 按说话人或正则挑台词核对
node exp/role_lines.mjs output/某书/第一集/episode.json --speaker narrator --match "车站"

# 把「对白被分给旁白」的句子指定回角色（先用 --show 看上下文，再 --set 场号#事件序号=角色ID）
node exp/set_speakers.mjs output/某书/第一集/episode.json output/某书/第一集/align.json --show "8#12" --around 4
node exp/set_speakers.mjs output/某书/第一集/episode.json output/某书/第一集/align.json --set "8#12=ren" --write

# 给边界句算「建议 --force 清单」：取原文行里 4-gram 重合最高的一行，原文行无「」且重合达标、剧本不含「你」才建议强制
node exp/plan_force.mjs output/某书/第一集/align.json
```

`fix_attribution.mjs` 每次 `--write` 都会覆盖 `episode.before-fix.json`，所以同一集要一次写完（自动句和 `--force` 边界句合成一条命令），不要分两趟。`set_speakers.mjs` 另存 `episode.before-set.json`。

其他脚本：

- `inspect_episode.mjs <episode.json>`：打印剧本结构与 `production` 字段。
- `find_misattributed.mjs <episode.json> <novel.txt…>`：精确 / 4-gram 版归属检查，覆盖面比 `align_script.mjs` 小。
- `novel_context.mjs <报告.json> <种类> <novel.txt…>`：为可疑句打印原文上下文。
- `probe_voice_gender.mjs <episode.json> <输出目录> [报告.json]`：只读本地 `.cache/speech/*.wav`，按基频估每个角色的声线性别，并标出听起来像别人的句子。
- `probe_f0.mjs <wav…>`：量单个音频的基频中位数（男声 / 女声判定阈值 165 Hz）。
- `probe_noise.mjs <集目录>`：量成品里人声段与句间空隙的音量差，判断背景环境声是否过大。
- `cast_table.mjs <书目录> [--full]`：打印人物表（ID、姓名、性别、类别、别名、声线、各集台词数、简介），用来发现别名撞车和身份合并错误。
- `speaker_samples.mjs <episode.json> [--per N]`：按说话人打印台词数与首尾若干句，快速看某个角色的台词像不像他本人的。
- `check_gender_clash.mjs [书目录…] [--web 调研文件…]`：对已确认声线逐个检查性别冲突（渲染前 `confirmedCast` 会拒绝冲突的声线）；不给书目录时扫描 `output/` 下所有书，有冲突时退出码为 1。
- `enrich_cast.mjs [--book 书名] [--refresh-description] [--force-gender] [--align-profile] [--write]`：用网络调研结果补全人物表 `gender` 与简介。调研结果按 `{ 角色ID: { name, gender, gender_evidence, description, sources } }` 写成 `output/cast-web-main.json` 与 `output/cast-web-support.json`（文件缺失时脚本会提示并继续）。只改元数据，不动台词、声线确认记录和音频；`--write` 前会写 `*.before-enrich.json` 备份。
- `scan_merged.mjs <episode.json> <align.json> <novel.txt> [--min 0.6]`：找「角色台词里混入叙述片段」的句子（把被判为正常的角色台词按句号切开，某句与对齐原文行重合很低、却与紧邻前后几行重合很高）。
- `split_line.mjs <episode.json> --split "场号#事件序号|前半说话人|前半文本|后半文本" [--split …] [--write]`：把一条混合句拆成两条事件（前半与后半拼起来必须与原文完全一致），备份 `episode.before-split.json`。
- `render_queue.sh <书目录> [集名…]`：用 Bash 串行执行付费渲染。不给集名时处理该目录下所有「第X集」。某集失败时继续处理后续集，队列最终以非零状态退出。已有渲染锁的集由 CLI 拒绝处理。
- `sync_cast_voices.mjs <书目录> [--write]`：把 `制作项目/voice-approvals.json` 里已确认的声线同步到各集 `episode.json` 的角色表。`approve-voice` 只写被操作的那一集，其他集的 `cast` 可能还留着旧音色；渲染用的是项目级记录，所以音频不受影响，但旧音色会让 `probe_voice_gender.mjs` 误报「缺缓存」。只改元数据。
- `python exp/extract_epub.py <book.epub> <输出目录>`：按 OPF spine 抽取 EPUB 正文为 `001.txt…`（需要 Python 3 与 lxml）。提取器跳过正文不足 400 字的条目。提取完成后，可将输出目录传给 `split` 或 `plan`。
- `docs/minimax-system-voices.json`：MiniMax 系统音色清单（`voice_id` 与名称），选音色时查它；这是某次接口返回的快照，可能已经过时。

生成新剧本时的硬规则：原文引号内是角色台词，引号外的一切（叙述、动作、表情、场景、未加引号的内心独白）都归旁白；模型给出未声明的角色 ID 会被改成旁白，并在日志里提示。改 `lib/project.mjs` 里的 `systemPrompt` 会让已有剧本缓存失效，下次 `run` 会重新生成剧本（计费）。

## 音效与恢复

可将素材放入 `assets/ambience`、`assets/effects`、`assets/music`。可用英文小写、数字、下划线或连字符命名，例如 `assets/ambience/rain.wav`。混音时对白会自动压低环境音与配乐。环境声与音效也可用内置合成素材。

没有真实素材时，环境声用内置合成底噪，音量极小（句间比旁白低约 29 dB，说话时约低 38 dB），只保留一点房间感、不会变成数字静音。要调大调小用环境变量 `DRAMA_BED_LEVEL`（RMS 值，默认 0.004；旁白 0.11、角色 0.145 可作参照，旧版的 0.045 底噪明显）。只调这个值时重混不产生计费，配音缓存全部复用。

文字任务和正式渲染可以使用同一目录的缓存。音色设计、克隆和试听超时后，先核对该次调用状态。若进程异常退出且目录提示仍有任务，确认进程结束后再移除提示的锁文件。

[MiniMax 语音合成](https://platform.minimax.cn/docs/api-reference/speech-t2a-http) · [系统音色](https://platform.minimax.cn/docs/faq/system-voice-id) · [音色设计](https://platform.minimax.io/docs/api-reference/voice-design-design) · [音色克隆](https://platform.minimax.cn/docs/api-reference/voice-cloning-clone)
