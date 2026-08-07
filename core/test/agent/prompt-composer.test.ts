import { describe, expect, it } from "vitest";
import {
  composeInteractiveProposalAgentSystemPrompt,
  composeProposalAgentSystemPrompt,
  composeQueryAgentSystemPrompt,
} from "../../src/memory/application/agent/prompt-composer.ts";
import type { MemorySpaceTableDigest } from "../../src/memory/application/agent/digest.ts";

const DIGEST: MemorySpaceTableDigest = {
  tables: [
    {
      id: "table-1" as never,
      key: "characters",
      name: "角色",
      description: "登场角色",
      fields: [
        {
          id: "field-1" as never,
          key: "name",
          name: "名称",
          type: "short_text",
          required: true,
          options: [],
          referenceTableKey: null,
        },
        {
          id: "field-2" as never,
          key: "current_status",
          name: "当前状态",
          type: "short_text",
          required: false,
          options: [],
          referenceTableKey: null,
        },
      ],
    },
  ],
};

describe("composeInteractiveProposalAgentSystemPrompt", () => {
  it("要求提交前先陈述变更并征得用户明确同意", () => {
    const prompt = composeInteractiveProposalAgentSystemPrompt(DIGEST);
    // 陈述 + 征询 + 同意后才提交：一条连续指令，避免被拆散
    expect(prompt).toMatch(/陈述.*变更.*同意/s);
    expect(prompt).toContain("submit_proposal");
    // 用户不同意 / 无需变更时不得提交
    expect(prompt).toContain("不同意");
  });

  it("携带启用表/字段摘要（模型可见范围与工具一致）", () => {
    const prompt = composeInteractiveProposalAgentSystemPrompt(DIGEST);
    expect(prompt).toContain("characters");
    expect(prompt).toContain("current_status");
  });

  it("不含后台填表任务的整块消息框架（消息范围/处理块措辞）", () => {
    const prompt = composeInteractiveProposalAgentSystemPrompt(DIGEST);
    expect(prompt).not.toMatch(/处理块|消息范围|本轮消息中的对话内容/);
  });

  it("与后台填表 prompt 同源但确认要求更严格", () => {
    const interactive = composeInteractiveProposalAgentSystemPrompt(DIGEST);
    const background = composeProposalAgentSystemPrompt(DIGEST);
    // 后台模式是「自己确认无误后提交」；交互式必须是「征得用户同意后提交」
    expect(background).toContain("确认无误后调用 submit_proposal");
    expect(interactive).not.toContain("确认无误后调用 submit_proposal");
    expect(interactive).toContain("用户");
  });

  it("查询 prompt 不含任何填写指令（只读 Agent 无变更概念）", () => {
    const query = composeQueryAgentSystemPrompt(DIGEST);
    expect(query).not.toContain("submit_proposal");
    expect(query).not.toContain("mutate");
  });
});

describe("composeInteractiveProposalAgentSystemPrompt（待审快照）", () => {
  const pending = [
    {
      mutationId: "M1",
      op: "update",
      tableKey: "characters",
      recordId: "record-1",
      expectedRevisionId: "rev-1",
      patch: { current_status: "死亡" },
    },
    {
      mutationId: "M2",
      op: "create",
      tableKey: "characters",
      tempId: "tmp:1",
      patch: { name: "张三" },
    },
  ] as const;

  it("携带待审变更清单（mutationId + 操作摘要逐条渲染）", () => {
    const prompt = composeInteractiveProposalAgentSystemPrompt(DIGEST, pending);
    expect(prompt).toContain("M1 update characters record-1");
    expect(prompt).toContain("M2 create characters tmp:1");
  });

  it("流程改为：陈述清单 → 同意后直接提交；放弃用 drop_mutate 全部丢弃", () => {
    const prompt = composeInteractiveProposalAgentSystemPrompt(DIGEST, pending);
    expect(prompt).toContain("submit_proposal");
    expect(prompt).toContain("drop_mutate");
    // 待审变更已存在：不再要求重新用 mutate 构建
    expect(prompt).not.toMatch(/用 mutate 增量构建变更/);
    expect(prompt).toContain("当前待审变更清单");
  });

  it("无待审快照时行为与现状完全一致", () => {
    const plain = composeInteractiveProposalAgentSystemPrompt(DIGEST);
    expect(plain).toMatch(/陈述.*变更.*同意/s);
    expect(plain).toContain("用 mutate 增量构建变更");
  });
});
