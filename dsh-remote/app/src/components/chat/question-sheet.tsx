import { useMemo, useState } from "react";
import { ScrollView, View, StyleSheet } from "react-native";
import { ApprovalCard, type ApprovalCardAnswers } from "../approval-card";
import { buildAnswerPayload, mapQuestionsToCard } from "../../lib/questions";
import type { Question, QuestionAnswerPayload } from "../../lib/types";
import { WallpaperPlate } from "../common/wallpaper-plate";

/**
 * The blocking ask_user_question card: one host batch at a time, rendered with
 * the shared ApprovalCard (radios/checkboxes/custom text/paging already live
 * there). Submitting sends the whole batch; dismissing declines it.
 */
export function QuestionSheet({
  question,
  submitting = false,
  pendingCount = 1,
  onSubmit,
  onDecline,
}: {
  question: Question;
  submitting?: boolean;
  pendingCount?: number;
  onSubmit: (submission: QuestionAnswerPayload) => void;
  onDecline: () => void;
}) {
  const [answers, setAnswers] = useState<ApprovalCardAnswers>({});
  const cardQuestions = useMemo(() => mapQuestionsToCard(question), [question]);
  return (
    <View className="overflow-hidden border-t border-border px-4 pb-2 pt-3" accessibilityLabel="需要你的回答">
      <WallpaperPlate pointerEvents="none" style={StyleSheet.absoluteFill} />
      <ScrollView style={{ maxHeight: 320 }} nestedScrollEnabled keyboardShouldPersistTaps="handled">
        <ApprovalCard
          key={question.id}
          title="需要你的回答"
          questions={cardQuestions}
          answers={answers}
          onAnswersChange={setAnswers}
          status={submitting ? "submitting" : "pending"}
          submitLabel={pendingCount > 1 ? "提交回答（1 / " + pendingCount + "）" : "提交回答"}
          onSubmit={() => onSubmit(buildAnswerPayload(question, answers))}
          onDismiss={onDecline}
        />
      </ScrollView>
    </View>
  );
}
