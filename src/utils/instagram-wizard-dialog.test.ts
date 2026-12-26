import { describe, expect, it } from 'vitest';
import { Window } from 'happy-dom';
import { instagramWizardDialogs } from './instagram-wizard-dialog';

const PICKER = '<div role="dialog" id="picker" aria-label="Create new post"><button>Select from computer</button></div>';
const NOTICE = '<div role="dialog" id="notice" aria-label="Notifications"><button>OK</button></div>';

function ids(html: string): string[] {
  const window = new Window();
  window.document.body.innerHTML = html;
  return instagramWizardDialogs(window.document as unknown as Document).map((dialog) => dialog.id);
}

describe('instagramWizardDialogs', () => {
  it.each(['Crop', 'Edit'])('finds the video %s dialog next to a leftover create picker', (label) => {
    const step = `<div role="dialog" id="step" aria-label="${label}"><button>Next</button><video></video></div>`;
    expect(ids(step + PICKER)).toEqual(['picker', 'step']);
  });

  it('finds the photo Crop dialog, which previews the photo as a background image', () => {
    const step = '<div role="dialog" id="step" aria-label="Crop"><button>Next</button><div style="background-image: url(\'blob:https://www.instagram.com/x\')"></div></div>';
    expect(ids(step + PICKER)).toEqual(['picker', 'step']);
  });

  it('keeps ignoring an unrelated overlay while a create dialog is open', () => {
    expect(ids(NOTICE + PICKER)).toEqual(['picker']);
  });

  it('searches every dialog when no create dialog is open', () => {
    expect(ids('<div role="dialog" id="crop" aria-label="Crop"></div>')).toEqual(['crop']);
  });
});
