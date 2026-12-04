/** Watch · Home & Hazards workspace (placeholder until built). */

import type { Workspace } from '../../app/workspace.js';
import { ICONS, h, fill } from '../../app/dom.js';

export const watch: Workspace = {
  id: 'watch',
  name: 'Watch · Home & Hazards',
  short: 'Watch',
  color: '#FBBF24',
  icon: ICONS.watch,
  question: 'What is coming to the places I care about, and do I need to do anything?',
  mount(ctx) {
    fill(ctx.panel.answer, h('div', { class: 'headline' }, 'Coming soon'));
  },
};
