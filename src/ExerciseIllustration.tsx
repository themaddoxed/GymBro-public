import { exercises } from './catalog'

// Original diagrams of a single position. Coordinates are in a 160 × 120 frame.
const hanging = { head: [80, 39], body: 'M58 10L78 53H82L102 10M80 53V80L73 111M80 80L87 111', support: 'M30 10H130' }
const raised = { head: [80, 14], body: 'M51 27L57 53L80 30L103 53L109 27M80 30V65L73 98M80 65L87 98', support: 'M30 27H130' }
const poses: Record<string, typeof hanging> = {
  pullup_strict_pronated: raised,
  negative_pullup: { ...raised, support: 'M30 27H130M61 104H99V116H61Z' },
  dead_hang_two_hands: hanging,
  scapular_pullup: { ...hanging, head: [80, 34], body: 'M58 10L78 48H82L102 10M80 48V75L73 106M80 75L87 106' },
  inverted_row_supported: { head: [37, 46], body: 'M47 57L63 19M47 57L134 101L140 92', support: 'M16 104H148M51 19H75' },
  parallel_bar_dip: { head: [80, 17], body: 'M51 62L69 32H91L109 62M80 32V73L73 109M80 73L87 109', support: 'M35 62H62M98 62H125M49 62V114M111 62V114' },
  pushup_floor: { head: [29, 47], body: 'M42 54L129 85L132 96M42 54V96', support: 'M14 99H146' },
  squat_bodyweight: { head: [76, 25], body: 'M81 38L100 72L59 69L66 104H48M81 38H31', support: 'M25 108H135' },
}

export function ExerciseIllustration({ id }: { id: string }) {
  const pose = poses[id]
  const exercise = exercises.find(item => item.id === id)
  if (!pose || !exercise) return null
  return (
    <svg role="img" aria-label={exercise.nameRu} viewBox="0 0 160 120" width="160"
      style={{ display: 'block', maxWidth: '100%', margin: '0.5rem auto' }}
      fill="none" strokeLinecap="round" strokeLinejoin="round">
      <path d={pose.support} stroke="currentColor" strokeWidth="4" />
      <path d={pose.body} stroke="var(--accent)" strokeWidth="7" />
      <circle cx={pose.head[0]} cy={pose.head[1]} r="10" fill="var(--accent)" />
    </svg>
  )
}
