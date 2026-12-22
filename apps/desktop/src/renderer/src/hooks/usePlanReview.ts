import type { Dispatch, SetStateAction } from "react";
import type { PlanApprovalState, PlanExecutionTarget, ProjectSnapshot } from "@coilcoil/runtime-protocol";
import { countFeature } from "../featureUse";

/** Answer a plan that is waiting for the person at this window. Lives outside App.tsx to keep App within its line limit. */
export function usePlanReview(runtimeId: string | undefined, setProjectState: Dispatch<SetStateAction<ProjectSnapshot>>): {
  approvePlan(planId: string, target: PlanExecutionTarget, agent?: string): Promise<PlanApprovalState>;
  rejectPlan(planId: string): Promise<PlanApprovalState>;
} {
  const review = async (command: Extract<Parameters<typeof window.coilcoil.request>[0], { type: "approve_plan" | "reject_plan" }>): Promise<PlanApprovalState> => {
    if (!runtimeId) throw new Error("当前会话尚未准备好。");
    const plan = await window.coilcoil.request<PlanApprovalState>(command, runtimeId);
    countFeature("plan.review");
    setProjectState((current) => ({ ...current, planApproval: plan }));
    return plan;
  };
  return {
    approvePlan: async (planId, target, agent) => {
      const plan = await review({ type: "approve_plan", planId, target, agent });
      if (target === "subagent") countFeature("subagent.run");
      return plan;
    },
    rejectPlan: (planId) => review({ type: "reject_plan", planId }),
  };
}
