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
  hype: {
    name: 'Hype video',
    mode: 'video',
    description: 'Cut a montage to music and land the big moments on the drops.',
    // The pipeline step with the full playbook for this kind of video.
    step: 'hype',
    // These fields define the format, so library and project style leave them alone.
    owns: ['structure', 'video', 'deliverables'],
    beats: [
      'The quiet open',
      'The climb',
      'First drop',
      'Catch your breath',
      'The biggest drop',
      'The cliffhanger'
    ],
    style: {
      audience: 'Followers, and people meeting the creator for the first time.',
      voice: 'Bold, funny and honest. Short lines in the creator’s own words.',
      visuals: 'Big type, strong contrast and real footage. Give every transition a reason.',
      structure:
        'Start slow, accelerate and land each drop on a milestone. Leave room to breathe and end on a cliffhanger. Put the human story ahead of statistics.',
      video:
        'Montage, no narrator. Choose the music with the creator first and cut to it. Show an early proxy.',
      slides: 'One big moment per slide, with a striking image and a few words.',
      deliverables:
        'Main film, a vertical reel cut separately, thumbnails, description with credits and a reel caption.',
      privacy: 'Check every screen, photo and clip for private details, again in the finished films.'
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
  const owned = template?.mode === project.mode ? (template.owns ?? []) : []
  for (const layer of [globalStyle, project.projectStyle, project.style])
    for (const [k, v] of Object.entries(layer || {}))
      if (Object.hasOwn(fields, k) && v?.trim() && (layer === project.style || !owned.includes(k)))
        result[k] = v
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
