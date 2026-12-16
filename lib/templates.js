export const fields = {
  audience: 'Audience',
  voice: 'Voice & vocabulary',
  visuals: 'Visual identity',
  structure: 'Story & pacing',
  video: 'Video direction',
  slides: 'Slide direction',
  deliverables: 'Deliverables',
  examples: 'Reference examples',
  privacy: 'Privacy requirements'
}
export const templates = {
  youtube: {
    name: 'YouTube creator',
    mode: 'video',
    description: 'Open with a hook, build the story and plan your release.',
    beats: ['The hook', 'Set the scene', 'Show how it works', 'The payoff', 'Closing'],
    style: {
      audience: 'Curious viewers, including newcomers.',
      voice: 'Conversational, direct, specific.',
      visuals: 'Bold graphic titles, high contrast, clear focal point.',
      structure: 'Lead with the result. Cut repetition and keep momentum.',
      video: 'Start with a short hook and end with one clear invitation.',
      slides: 'Use a striking image and a short headline for each idea.',
      deliverables: 'Main video, thumbnail options, description and chapters. Ask before making a Short.'
    }
  },
  walkthrough: {
    name: 'Product walkthrough',
    mode: 'video',
    description: 'Guide customers through a feature, step by step.',
    beats: [
      'What you’ll accomplish',
      'Before you start',
      'Walk through the steps',
      'Check the result',
      'Next steps'
    ],
    style: {
      audience: 'Existing customers learning a specific feature.',
      voice: 'Calm and helpful. Use exact product labels and sentence case.',
      visuals: 'Clean brand colours. Keep the product UI legible.',
      structure: 'State the goal, show the steps and confirm success. Leave time to follow along.',
      video: 'Start directly on the feature. No intro montage, hype, music or subscription request.',
      slides: 'One task per slide, with a screenshot and a short instruction.',
      deliverables:
        'Walkthrough, captions and transcript. No promotional thumbnails, Shorts or upload copy.',
      privacy: 'Use demo data. Check customer information and internal URLs before delivery.'
    }
  },
  presentation: {
    name: 'Presentation',
    mode: 'slides',
    description: 'Shape a talk around key ideas, evidence and next steps.',
    beats: ['Opening', 'The challenge', 'Key idea', 'Evidence', 'Takeaway'],
    style: {
      audience: 'A live audience.',
      voice: 'Plain language and short, concrete claims.',
      visuals: 'Readable type and restrained diagrams. Keep contrast high.',
      structure: 'Build one idea at a time toward a clear conclusion.',
      video: 'Follow the speaker notes. Time diagram builds to narration.',
      slides:
        'Put detail in speaker notes. When a relationship needs explaining, illustrate it with an original SVG. Let the presenter step through each reveal.',
      deliverables: 'Offline presentation, PDF and speaker notes.'
    }
  },
  blank: {
    name: 'Blank production',
    mode: 'video',
    description: 'Bring your own structure and creative direction.',
    beats: [],
    style: {}
  }
}
export function effectiveStyle(globalStyle = {}, project) {
  const template = templates[project.template]
  const result = { ...template?.style }
  // A companion keeps the editorial defaults, but a deck should not
  // automatically request YouTube chapters (or a video request a PDF).
  if (project.fixedMode && template?.mode !== project.mode) delete result.deliverables
  for (const layer of [globalStyle, project.projectStyle, project.style])
    for (const [k, v] of Object.entries(layer || {}))
      if (Object.hasOwn(fields, k) && v?.trim()) result[k] = v
  result.privacy = [
    ...new Set(
      [
        template?.style.privacy,
        globalStyle?.privacy,
        project.projectStyle?.privacy,
        project.style?.privacy
      ].filter(Boolean)
    )
  ].join('\n')
  return result
}
