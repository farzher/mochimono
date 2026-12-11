// A source path alone is not a backup. Smaller renditions cannot restore the original.
export const isBackup = copy => copy.kind !== 'source' && copy.representation === 'original' &&
  copy.verified && (!copy.encrypted || copy.recoveryReady === true);

export const hasBackup = copies => copies.some(isBackup);
