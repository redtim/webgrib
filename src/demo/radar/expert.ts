/** Expert mode's radar controls, in the left panel: heading, colour scale, site, product, status. */

import { PRODUCTS, RANGE_FOLDED_COLOR, type ProductId } from '../../radar/colors.js';
import type { RadarController, RadarSnapshot } from '../../radar/controller.js';
import { drawScale } from '../../radar/legend.js';
import { convertSpeed, getUnitPref, onUnitChange, unitLabel } from '../units.js';
import { expertSubtitle, radarStatus } from './rules.js';

const PRODUCT_IDS: ProductId[] = ['REF', 'VEL'];

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

export class RadarPanel {
  private readonly subtitle = el('span', 'radar-subtitle');
  private readonly scale = el('canvas', 'radar-scale');
  private readonly ends = el('div', 'radar-ends');
  private readonly folded = el('div', 'radar-folded');
  private readonly site = el('select');
  private readonly buttons = new Map<ProductId, HTMLButtonElement>();
  private readonly status = el('div', 'radar-status');
  private drawnSites = '';
  private drawnProduct: ProductId | '' = '';

  constructor(private readonly root: HTMLElement, controller: RadarController) {
    const header = el('div', 'radar-header');
    header.append(el('strong', '', 'NEXRAD'), this.subtitle);

    this.scale.width = 256;
    this.scale.height = 10;
    const swatch = el('i');
    swatch.style.background = `rgb(${RANGE_FOLDED_COLOR})`;
    this.folded.append(swatch, 'range folded');

    this.site.setAttribute('aria-label', 'Radar site');
    this.site.addEventListener('change', () => controller.setSite(this.site.value));

    const products = el('div', 'radar-product-list');
    for (const id of PRODUCT_IDS) {
      const button = el('button', 'level-btn', PRODUCTS[id].label);
      button.addEventListener('click', () => controller.setProduct(id));
      this.buttons.set(id, button);
      products.appendChild(button);
    }

    root.append(
      header, this.scale, this.ends, this.folded,
      el('div', 'level-slider-title', 'Site'), this.site,
      el('div', 'level-slider-title', 'Product'), products,
      this.status,
    );

    onUnitChange(() => {
      if (this.drawnProduct) this.drawLegend(this.drawnProduct);
    });
  }

  render(snapshot: RadarSnapshot): void {
    const { view, frame, sites, loading } = snapshot;
    this.root.hidden = false;

    const grid = frame?.grids[view.product];
    this.subtitle.textContent = expertSubtitle(frame?.site ?? view.site, grid?.elevation ?? null, frame?.vcp ?? null);

    const siteList = `${view.site} ${sites.join()}`;
    if (siteList !== this.drawnSites) {
      this.drawnSites = siteList;
      this.site.replaceChildren(...sites.map((id) => new Option(id, id, false, id === view.site)));
      this.site.value = view.site;
    }
    for (const [id, button] of this.buttons) {
      const tilt = frame?.grids[id];
      const label = tilt ? `${PRODUCTS[id].label} · ${tilt.elevation.toFixed(1)}° tilt` : PRODUCTS[id].label;
      if (button.textContent !== label) button.textContent = label;
      button.classList.toggle('active', id === view.product);
    }
    if (view.product !== this.drawnProduct) {
      this.drawnProduct = view.product;
      this.drawLegend(view.product);
    }

    const waiting = !frame && (loading > 0 || (view.mode === 'live' && !snapshot.problem));
    this.status.textContent = radarStatus(snapshot) || (waiting ? 'Loading…' : '');
  }

  hide(): void {
    this.root.hidden = true;
  }

  private drawLegend(product: ProductId): void {
    const { low, high } = drawScale(this.scale, product);
    // Velocity follows the app's speed unit; reflectivity has only the one.
    const speed = product === 'VEL';
    const show = (value: number) => Math.round(speed ? convertSpeed(value, getUnitPref('speed')) : value);
    const unit = speed ? unitLabel('speed') : PRODUCTS[product].unit;
    this.ends.replaceChildren(...[String(show(low)), unit, String(show(high))].map((text) => el('span', '', text)));
    this.folded.hidden = !speed;
  }
}
