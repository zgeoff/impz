# Making a new imp from another one

A fork is two steps: copy the source into saved files, then create an imp from them. The first step
holds the source's turn and the second holds the fork's, so a fork never holds two imps at once. The
source is free again before the fork exists.

This folder decides who may copy what, and in which order. The core copies the disk and the memory,
and creates the imp. The core's rules for a definition say what a fork brings along, so this folder
lists no field.

The caller's rights can shrink while a big disk is copied, and the source can move to another
project. So the transaction that makes the fork checks both again. It copies the grants too: a fork
has them before its first process runs, or it doesn't exist.

A fork of a checkpoint copies nothing, so it takes no turn, and a busy source notices nothing. The
same last transaction finds the checkpoint again and holds its files. A checkpoint that goes in the
meantime refuses the fork.

A capture stays under this folder's hold until the fork has holds of its own. A killed impd leaves
no call that could use one, so the next start drops them all. That is done once the imps are back,
because the core first has to finish or drop the captures that the kill cut.

`memoryForks` says whether the host has memory forks on. A client asks for it first, because an impd
that doesn't know the field would make a disk fork without a word.

The [page of the feature](../../../../../docs/design/features/forks.md) holds the refusals, what
happens when something arrives in the middle, and what is still open.
