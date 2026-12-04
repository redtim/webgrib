/** Spyglass entry point: the shared shell plus the six workspaces. */

import './app.css';
import { Shell } from './shell.js';
import { water } from '../workspaces/water/index.js';
import { wind } from '../workspaces/wind/index.js';
import { snow } from '../workspaces/snow/index.js';
import { trail } from '../workspaces/trail/index.js';
import { watch } from '../workspaces/watch/index.js';
import { lab } from '../workspaces/lab/index.js';

new Shell(document.getElementById('app')!, [water, wind, snow, trail, watch, lab]);
