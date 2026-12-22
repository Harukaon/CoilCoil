import type { ClassifierQuestion, ImageContent, JsonObject } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const stringMap = Type.Record(Type.String(), Type.String());
const classifierQuestion = Type.Union([
  Type.Object({ type: Type.Literal("choice"), instructions: Type.String(), criteria: stringMap }),
  Type.Object({ type: Type.Literal("score"), instructions: Type.String(), criteria: Type.Array(Type.String()) }),
  Type.Object({ type: Type.Literal("bool"), instructions: Type.String(), criteria: Type.Object({ true: Type.String(), false: Type.String() }) }),
]);

function promptImages(ctx: ExtensionContext): ImageContent[] {
  const latest = ctx.sessionManager.getBranch().slice().reverse().find((entry) => entry.type === "message" && entry.message.role === "user");
  if (latest?.type !== "message" || latest.message.role !== "user" || !Array.isArray(latest.message.content)) return [];
  return latest.message.content.filter((block): block is ImageContent => block.type === "image");
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: {} };
}

export default function modelTasks(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "model_tasks",
    label: "生图与分类模型",
    description: "List signed-in image generation and classification models or call one by its exact provider and model ID. Use when the user requests image generation or structured classification. Generated images are displayed in the conversation. Use usePromptImages to include the images attached to the latest user message.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("list"), Type.Literal("generate_images"), Type.Literal("classify")]),
      provider: Type.Optional(Type.String({ description: "Provider ID reported by list" })),
      model: Type.Optional(Type.String({ description: "The exact model ID reported by list" })),
      prompt: Type.Optional(Type.String({ description: "Image generation prompt" })),
      aspectRatio: Type.Optional(Type.String()),
      size: Type.Optional(Type.String()),
      usePromptImages: Type.Optional(Type.Boolean()),
      state: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      questions: Type.Optional(Type.Record(Type.String(), classifierQuestion)),
    }),
    constrainedSampling: false,
    async execute(_id, args, signal, _onUpdate, ctx) {
      const registry = ctx.modelRegistry;
      if (args.action === "list") {
        const options = { signal };
        const [images, classifiers] = await Promise.all([
          registry.getAvailableOfType("image", args.provider, options),
          registry.getAvailableOfType("classifier", args.provider, options),
        ]);
        return textResult(JSON.stringify([...images, ...classifiers].map(({ type, provider, id, name, input }) => ({
          type, provider, id, name, input,
        })), null, 2));
      }
      if (!args.provider?.trim() || !args.model?.trim()) throw new Error("请先用 list 找到服务商和模型 ID。");
      const images = args.usePromptImages ? promptImages(ctx) : [];
      if (args.usePromptImages && !images.length) throw new Error("最近一条用户消息没有附带图片。");
      const options = { signal, sessionId: ctx.sessionManager.getSessionId() };
      if (args.action === "generate_images") {
        const model = registry.getModelOfType("image", args.provider, args.model);
        if (!model) throw new Error(`生图模型不存在：${args.provider}/${args.model}`);
        if (!args.prompt?.trim()) throw new Error("请提供生图提示词。");
        if (images.length && !model.input.includes("image")) throw new Error("这个生图模型不支持图片输入。");
        const result = await registry.generateImages(model, {
          input: [{ type: "text", text: args.prompt }, ...images],
        }, { ...options, aspectRatio: args.aspectRatio, size: args.size });
        if (result.usage) pi.appendUsage({ kind: "image_generation", provider: result.provider, model: result.model, usage: result.usage });
        if (result.stopReason !== "stop") throw new Error(result.errorMessage ?? "生图未完成。");
        const generatedImages = result.output.filter((item): item is ImageContent => item.type === "image");
        if (!generatedImages.length) throw new Error("模型未返回图片。");
        const text = result.output.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
        return {
          content: [{ type: "text" as const, text: [`已生成 ${generatedImages.length} 张图片，已显示在当前对话。`, text].filter(Boolean).join("\n") }],
          details: { generatedImages },
        };
      }
      const model = registry.getModelOfType("classifier", args.provider, args.model);
      if (!model) throw new Error(`分类模型不存在：${args.provider}/${args.model}`);
      if (!args.questions || !Object.keys(args.questions).length) throw new Error("请提供至少一个分类问题。");
      if (images.length && !model.input.includes("image")) throw new Error("这个分类模型不支持图片输入。");
      const result = await registry.classify(model, {
        state: (args.state ?? {}) as JsonObject,
        questions: args.questions as Record<string, ClassifierQuestion>,
        images: images.length ? images : undefined,
      }, options);
      if (result.usage) pi.appendUsage({ kind: "classification", provider: result.provider, model: result.model, usage: result.usage });
      if (result.stopReason !== "stop") throw new Error(result.errorMessage ?? "分类未完成。");
      return textResult(JSON.stringify({ answers: result.answers, responseId: result.responseId }, null, 2));
    },
  });
}
