import type { Shot } from '../contract.js';
import type { ReferenceShot } from './contract.js';

export function referenceLayoutFor(shot: ReferenceShot): Shot['layout'] {
  const layout = shot.layout;
  const middle = shot.frames[1] ?? shot.frames[0]!;
  if (
    layout.textBlockCount >= 3 ||
    (layout.topBand > 0.015 && layout.middleBand > 0.015 && layout.bottomBand > 0.015)
  ) {
    return 'list';
  }
  if (
    layout.bottomBand > layout.topBand &&
    layout.bottomBand >= layout.middleBand &&
    middle.faces.length > 0
  ) {
    return 'evidence';
  }
  if (layout.headlineCount > 0) return 'statement';
  if (layout.textBlockCount <= 2 && layout.textDensity < 0.03) return 'quote';
  return 'statement';
}
