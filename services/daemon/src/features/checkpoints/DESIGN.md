# Saving an imp's disk, and going back to it

A checkpoint is a set of saved files with a hold for its imp. Take away the hold and the checkpoint
is gone, though its files stay while a pin or a fork holds them too. A label is part of the hold, so
it can't name a checkpoint that was removed.

The core copies the disk and puts it back, and finishes a restore that a killed impd left half done.
This folder decides who may ask, what a checkpoint is called, how many an imp may have, and who
keeps one.

impd never removes a checkpoint to make room for another. Somebody may be counting on it as their
way back, so a full budget refuses the new one and names the oldest. impd makes this decision before
it wakes or freezes the guest, and in the imp's turn, so two calls at once can't both take the last
place.

A pin is a second hold on the same files, in the name of whoever pinned it. That is why a pinned
checkpoint outlives its imp, and why one caller can't drop another's pin. Someone who manages the
host can drop every pin.

An imp's checkpoints go in the commit that deletes its row. A removal that a restart cut, or the
undo of a create, deletes an imp without telling this folder. So at start and every ten minutes this
folder drops the holds of imps that no longer exist, and leaves each pin alone.

A removal waits for the imp's turn. A restore reads the checkpoint's files without a hold of its
own, so a removal in the middle would delete the disk that it copies.

The [page of the feature](../../../../../docs/design/features/checkpoints.md) holds the refusals,
what happens when something arrives in the middle, and what is still open.
