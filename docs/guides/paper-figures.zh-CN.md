# 论文配图

客户端内置助手「论文配图」通过 `paperbanana` Skill 运行 PaperBanana 的上游 Python 引擎，支持方法示意图和 matplotlib 统计图。提供方法文字或数据，并说明图注或表达意图，即可开始。图像保存在当前工作区的 `output/paper-figures/<时间>/`，使用现有文件预览打开。

## 首次设置

客户端启动时只在后台同步随包文件并导入技能指令，不安装 Python 或依赖，不下载参考集，也不要求令牌。缺少资源时可继续聊天和使用媒体功能。

首次使用前请准备 Python 3.12。助手会检查版本，在客户端用户数据目录的 `paperbanana/venv` 创建独立环境并安装引擎已有依赖。已满足依赖的环境会复用。本次 Windows 环境占用约 256 MB，实际大小取决于平台和依赖版本。不会安装 Gradio、Streamlit 或常驻服务。

引擎首次启动前，在用户数据目录的 `paperbanana/engine/configs/model_config.yaml` 填写凭据。Windows 默认用户数据目录通常是 `%APPDATA%/OpenH3`；开发版使用独立目录，升级用户可能沿用旧目录。应以加载的 Skill 旁 `engine-location.json` 中的绝对路径为准。

| 配置字段                        | 填写内容                                                       |
| ------------------------------- | -------------------------------------------------------------- |
| `api_keys.local_openai_api_key` | 文本令牌，分组与 `gateway.text_group` 一致（默认 `default`）   |
| `api_keys.openai_api_key`       | 生图令牌，分组与 `gateway.image_group` 一致（默认 `主流生图`） |
| `api_keys.google_api_key`       | 同一个生图令牌，用于网关 Gemini 原生入口                       |

默认文本模型为 `local/gpt-6.1-sol`，默认生图为 `images/nano-banana-3`。NewAPI 的一个令牌对应一个分组；文本和生图默认使用不同分组，使用两类模型时需要两个令牌。只生成统计图时只需文本令牌。密钥只填写在用户目录配置中，不发到聊天、不放进命令行或安装包。

输入内容和选中的参考图会发送至配置的模型网关。统计图还会以当前用户权限运行模型生成的 Python 代码。每次都须先征得用户明确同意，再使用 `--task plot --allow-plot-code`。独立工作进程没有安全沙箱。

首次生成会通过 `data.hf_endpoint` 指定的 Hugging Face 镜像匿名下载对应任务的参考集。按上游 Parquet 文件大小估计，方法图约 241 MB，统计图约 51 MB。解压后还需约 246 MB 和 52 MB。参考集齐备后复用本地文件。默认 `https://hf-mirror.com`；可以直连时将此项设为空。下载失败时修复网络后重试，不应禁用参考检索来掩盖失败。

## 参数和费用

默认快跑为 1 个候选、最多 2 轮评审；成品或多候选模式为 10 个候选、最多 3 轮评审。首次使用先跑一个候选。方法图完整流程每个候选最多生成 `2 + 评审轮次` 张图，提前停止会减少调用，重试可能增加费用。成品模式可能耗时数十分钟。

默认 `--figure-size 7-9cm` 对 nano-banana-3 发送 `size: 2k`。按每张 $0.10 举例，快跑生图部分最多约 $0.40，成品模式约 $5，另加文本费用。价格会变化，切换模型或估价时先运行 Skill 中的 `list_models.py`。它从网关公开目录分别列出文本、生图分组的可用模型与价格，从本地配置读取网关地址和分组，请求中不携带令牌。

生图备选为 `images/gpt-image-2.6-flare` 和 `gemini-3.1-flash-image`。Gemini 原生入口完整传递比例和 1K/2K/4K 参数；nano-banana-3 使用分辨率档位，其他 Images 模型以横、竖、方三档近似比例。需要严格 21:9 时选择 Gemini 原生模型，并核对实际产物尺寸。

## 维护与验证

上游固定为 `dwzhu-pku/PaperBanana` 的 `9ceea039be86dd40294361856a4b7bf097d9e2b7`。提示词和风格指南沿用上游。补丁位于 `resources/skills/paperbanana/scripts/paperbanana-engine.patch`，包括任务类型/结果提取、网关地址、图像协议参数、HF 镜像，凭据检查、参考路径校验、统计图运行确认、候选异常隔离和全失败退出码。

内置助手目录位于 `core/crates/openh3-app/assets/builtin-assistants/`，嵌入在 Core 二进制中。发布时须同时构建含 `paper-figures` 条目的 Core 并打包其资源；只更新桌面 TypeScript 不会让旧 Core 出现新助手。使用主线现有的 `bun run core:build` 和 `bun run core:build:local-bundle` 准备本地 Core 与配套运行资源，再按正常桌面打包流程构建。

重建或校验资源包：

```text
python resources/skills/paperbanana/scripts/prepare_bundle.py --upstream <固定版本的上游仓库>
python resources/skills/paperbanana/scripts/prepare_bundle.py --upstream <固定版本的上游仓库> --verify
```

升级时同步引擎代码，保留 `model_config.yaml`、参考集、运行结果和 venv。若引擎文件与原资源不一致，初始化会将旧引擎保留为 `engine.replaced-*` 备份并重新同步；用户配置、数据和结果继续保留。若用户手工修改了导入的 Skill，初始化保留该 Skill ，避免覆盖。导入失败会恢复旧引擎与旧指令，可重启客户端重试。可选初始化异常只记录简短的调试信息，不记录配置或密钥。

当前上游命令只保存 PNG；统计图代码和阶段结果保留在执行期间的内存中，不提供可编辑矢量文件或持久化阶段历史。单个候选异常会报告失败并继续其他候选；全部无图时退出码非零。

取消时需终止运行进程树。引擎附带 Apache-2.0 许可。[上游 README](https://github.com/dwzhu-pku/PaperBanana/blob/9ceea039be86dd40294361856a4b7bf097d9e2b7/README.md#disclaimer) 另有专利和商业使用声明，商业使用或分发前须核查授权。

回滚时移除资源包、初始化迁移条目与内置助手并重新构建。用户可在客户端移除 `paperbanana` Skill，随后删除用户数据目录中的 `paperbanana`；删除前自行保留配置与需要的结果。
