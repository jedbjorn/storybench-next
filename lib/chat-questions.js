// An unanswered question is never permission to run a tool. Collect the whole
// questionnaire before replying. A skipped item cancels the native request.
export async function collectAnswers(questions, ask, active) {
  if (!ask || !Array.isArray(questions) || !questions.length) return null
  const answers = []
  try {
    for (const q of questions) {
      if (
        !active() ||
        typeof q?.question !== 'string' ||
        !q.question.trim() ||
        !Array.isArray(q.options)
      )
        return null
      const choices = q.options.map(({ label, description }) => ({
        label,
        ...(description && { description })
      }))
      if (q.custom === false && !choices.length) return null
      if (choices.some((c) => typeof c.label !== 'string' || !c.label.trim())) return null
      const multiple = q.multiple === true || q.multiSelect === true
      const values = await ask({
        title: q.header || 'Question',
        prompt: q.question,
        choices,
        ...(q.custom === false && { custom: false }),
        multiple
      })
      if (
        !active() ||
        !Array.isArray(values) ||
        !values.length ||
        (!multiple && values.length > 1) ||
        values.some(
          (value) =>
            typeof value !== 'string' ||
            !value.trim() ||
            (q.custom === false && !choices.some((c) => c.label === value))
        )
      )
        return null
      answers.push(values)
    }
  } catch {
    return null
  }
  return answers
}
