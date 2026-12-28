// Only name known steps. Driver errors may contain paths, disk marks or internal child IDs.
export function pickRestoreReason(
  parked: Readonly<{
    step?: string | null;
    undoing?: boolean;
    waitingForChild?: boolean;
  }>,
) {
  if (parked.waitingForChild === true) {
    return 'Recovery must finish the child boot before the restore can continue.';
  }

  if (parked.undoing === true) {
    return 'Recovery must finish undoing the restore before you can use this imp.';
  }

  if (parked.step === 'swap') {
    return 'The disk swap could not finish. Recovery must establish which disk is in place.';
  }

  if (parked.step === 'boot') {
    return 'Recovery must check the restored guest before the boot can finish.';
  }

  if (parked.step === 'halt') {
    return 'Recovery must confirm the old VM has stopped before replacing its disk.';
  }

  if (parked.step === 'stage') {
    return 'Recovery must finish preparing the replacement disk.';
  }

  return 'The restore needs recovery before it can continue.';
}
