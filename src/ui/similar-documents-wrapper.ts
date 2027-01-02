/**
 * Wrapper for opening the Similar Documents dialog
 */

import { dialogURL } from './dialog-url';
import { Logger } from '../utils/logger';
import { getZotero } from '../utils/zotero-helper';
import { itemTitle } from '../utils/item-metadata';
import { identityFromItem } from '../core/identity-resolver';

class SimilarDocumentsWrapper {
  private logger: Logger;

  constructor() {
    this.logger = new Logger('SimilarDocumentsWrapper');
  }

  /**
   * Open the similar documents dialog for a given item.
   * Pass the stable identity as primitives so the dialog can recheck the
   * local ID without holding a cross-window reference to a Zotero item.
   */
  open(sourceItem: any, owner?: Window | null): void {
    const Z = getZotero();
    if (!Z) {
      this.logger.error('Zotero not available');
      return;
    }

    try {
      const identity = identityFromItem(sourceItem);
      if (!identity) return;
      const windowArgs = {
        ...identity,
        sourceItemId: sourceItem.id,
        sourceTitle: itemTitle(sourceItem),
      };

      const win = (owner ?? Z.getMainWindow()).openDialog(
        dialogURL('similarDocumentsDialog'),
        '',
        'chrome,centerscreen,resizable,dialog=no,width=900,height=600',
        windowArgs
      );

      if (win) {
        this.logger.info('Similar documents dialog opened');
      } else {
        this.logger.error('Failed to open similar documents dialog');
      }
    } catch (error) {
      this.logger.error('Error opening similar documents dialog:', error);
    }
  }
}

export const similarDocumentsWrapper = new SimilarDocumentsWrapper();
