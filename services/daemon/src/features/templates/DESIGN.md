# Making an image from an imp

The feature joins two calls. It asks the core to copy an imp's disk into saved files, and then asks
the images service to name those files. It adds the rules about the source.

It checks the name before it takes the imp's turn, so a name that is taken never freezes a guest.
The images service checks the name again as it writes it. The turn ends with the copy, so nobody
waits for the publish to use the imp.

One stored operation, of the kind `template.make`, covers the copy and the name, so a caller never
reads "succeeded" before the image has its name. What the caller may do lives in memory. impd
therefore ends a cut operation as failed at the next start, and the images service drops the files
that got no name.

A cancel ends the wait for the turn. A copy that began runs to its end, and the feature then drops
the files. A cancel that lands after the image has its name is too late to remove it, and the
operation can still say that it was cancelled. Look for the name in the list of images.

The feature stores its source by ID, so an imp that later takes the name of the source never speaks
for the template.

The [page of the feature](../../../../../docs/design/features/templates.md) holds the refusals, what
happens when something arrives in the middle, and what is still open.
