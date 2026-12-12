# 手机端四节点模型编排（契约草案）

> 目标：把“免费模型多次独立调用”从**主对话模型自己决定**改成**Shell 代码决定**。
> 主模型不支持原生工具调用、或只会 XML 工具调用时，框架不能靠它自觉；准入必须由代码测试给出，节点必须由人确认。

## 1. 节点与准入

| 节点 | 作用 | 准入测试 | 人的确认 |
|---|---|---|---|
| `understand` 理解与思考 | 复述目标、列约束、标出不确定点 | 同一提示发一次：能否稳定输出结构化要点；记录 nativeTools / xmlTools / textOnly / 延迟 | 看测试结果后点“确认此节点” |
| `plan` 计划 | 产出可执行步骤与每步验收 | 再发一次“给计划 + 每步怎么验”；测试结果预填计划器候选 | **看到计划答案之后**再确认（不是确认配置） |
| `execute` 多样化子执行 | 把计划拆成子任务，分给多个 API 来源的多个模型候选；并行/串行由配置决定 | 每个候选都跑一次最小工具调用；标记是否原生工具、是否 XML、是否纯文本 | 逐个候选确认可用，再确认节点 |
| `answer` 回答 | 汇总子执行结果，按用户要求成文 | 测试长上下文/汇总能力（可只测一次） | 确认最终回答模型 |

**硬规则**：任一节点 `confirmed !== true` 或准入测试未通过 ⇒ 整条 pipeline 拒绝运行，并在设置页指出缺哪一步。
不允许“主模型自己挑一个模型顶上”。

## 2. 数据（`files/usr/mobile-settings.json`）

```json
{
  "pipeline": {
    "nodes": {
      "understand": {
        "enabled": true,
        "candidates": [
          { "id": "c1", "label": "智谱 GLM-4-Flash", "baseUrl": "https://open.bigmodel.cn/api/paas/v4", "model": "glm-4-flash", "keyRef": "ZHIPU_API_KEY" }
        ],
        "selected": "c1",
        "admission": { "c1": { "nativeTools": false, "xmlTools": true, "textOnly": false, "latencyMs": 1200, "testedAt": 1765..., "error": null } },
        "confirmed": false,
        "confirmedAt": null,
        "prompt": "（可编辑的系统提示）"
      },
      "plan": { "...": "同上，建议两个候选" },
      "execute": { "candidates": [], "selected": [], "fanout": "parallel", "confirmed": false },
      "answer": { "...": "同上" }
    },
    "limits": { "timeoutMs": 120000, "retries": 1 }
  }
}
```

- **密钥不进这个文件**。`keyRef` 只存环境变量名；实际值放 `files/usr/pipeline-secrets.json`（0600）或直接读宿主环境。
  `GET /phone/settings` 永远不返回密钥原文；只返回 `hasKey: true/false`。
- 任何字段都可改；改 `candidates/selected/prompt/limits` 会把该节点 `confirmed` 置 false（需要重新确认），
  但**不会阻止保存**，也不会弹窗拦人。
- 测试结果只做“预填建议”：`admission` 写入后，UI 显示“建议：XML 工具，需包一层 XML 解析”，
  用户仍可改选别的候选或手写参数。

## 3. 桥端点（Kotlin，`PhoneBridge`）

1. `POST /phone/model-test`
   入参 `{ baseUrl, model, keyRef | apiKey, mode: "tools" }`；服务端发一条固定探针：
   - 提供一个 `get_time` 工具定义；
   - 期望返回 `tool_calls[0].function.name == "get_time"` ⇒ `nativeTools=true`；
   - 否则在文本里匹配 `<tool_call>` / `<function=` 结构 ⇒ `xmlTools=true`；
   - 都没有 ⇒ `textOnly=true`。
   返回 `{ ok, nativeTools, xmlTools, textOnly, latencyMs, sample, error }`。
   超时 20s；任何异常都写 `error`，不抛 500。
2. `POST /phone/pipeline/run`
   入参 `{ goal, nodes? }`；服务端读设置，逐节点执行：
   - 未确认/未启用/无候选 ⇒ `400 { error: "node X is not confirmed" }`；
   - 每个节点按 `selected` 调 OpenAI 兼容 `/chat/completions`；
   - `execute` 按 `fanout` 并行调用多个候选（每候选一个子任务），汇总为 JSON；
   - `answer` 汇总前三个节点的输出；
   - 全程带 `runCode`，写 `/phone/trace`，错误带节点名和候选 id。
3. `POST /phone/pipeline/reset-confirmation`（可选）：只清确认，不动配置。

## 4. 设置页（`mobile-settings/client.js`）

新增一节 **“模型编排（四节点）”**，位置在模型设置下：

- 每个节点一张卡片：开关、候选列表（增删）、选中项、提示词、限制、准入徽章、**测试**按钮、**确认**按钮。
- “测试”按钮跑 `/phone/model-test`，把结果写进 `admission` 并显示建议；用户随后可改任何字段。
- “确认”只在测试有结果后可用（测试失败也可确认？不：失败必须解释；允许“我知道它纯文本，仍用它做理解节点”这种显式豁免，
  但要在 `confirmed` 旁记 `waiver: true` 和原因）。
- “一键测试全部候选”只填建议，不自动确认、不锁定字段。
- 未确认节点的卡片用红边和一句“缺这一步，pipeline 不会运行”。

## 5. 为什么不在主对话里做

- 主模型可能没有原生工具调用；让它“自己决定调哪个模型”等于把准入交给不确定的能力。
- 代码测试能给出可复核的证据（native/XML/text、延迟、错误原文）；用户确认给出责任边界。
- 运行时的四段调用全部由 Shell 代码发起，主模型只收到最终答案，不参与选模型。

## 6. 落地顺序

1. `PhoneBridge` 加 `/phone/model-test`（先只支持 OpenAI 兼容端点）。
2. 设置页加四节点卡片与测试/确认按钮；配置存 `pipeline`。
3. `PhoneBridge` 加 `/phone/pipeline/run`；先串行 understand→plan→execute(单候选)→answer。
4. 再扩 `execute` 多候选并行、每个子任务独立模型。
5. 手机验收：未确认拒绝、测试预填、手改不被拦、四节点各跑一次。
