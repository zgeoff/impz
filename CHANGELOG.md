# Changelog

## [9.0.0-rc.17](https://github.com/zgeoff/impz/compare/v9.0.0-rc.16...v9.0.0-rc.17) (2027-01-02)

### ⚠ BREAKING CHANGES

- **api:** make an event position name its log ([#2037](https://github.com/zgeoff/impz/issues/2037))
- **api:** impId, originImpId, operationId, parentId, logId, bootId, snapshotId and clientId are now
  impID, originImpID, operationID, parentID, logID, bootID, snapshotID and clientID in the API, and
  ticketId is ticketID in the JSON of impz explain.
- **api:** answer a backup or a clean-up with its operation
  ([#2021](https://github.com/zgeoff/impz/issues/2021))
- **api:** moves.send answers { ticket } before the move has ended. Follow the ticket with
  moves.status({ ticket, waitSeconds }), which answers why and left, until isOpen is false.
- **api:** answer a create and a resize with their operations
  ([#2017](https://github.com/zgeoff/impz/issues/2017))
- **api:** make a template with a call of its own
  ([#2000](https://github.com/zgeoff/impz/issues/2000))
- **api:** give the memory ceiling, backup and cpu of each imp
  ([#2011](https://github.com/zgeoff/impz/issues/2011))
- **daemon:** give what an imp's disk takes as one figure
  ([#1997](https://github.com/zgeoff/impz/issues/1997))
- **daemon:** give every new imp an identity of its own
  ([#2003](https://github.com/zgeoff/impz/issues/2003))
- **api:** answer a fork with its operation ([#1985](https://github.com/zgeoff/impz/issues/1985))
- **api:** answer a checkpoint or restore with its operation
  ([#1979](https://github.com/zgeoff/impz/issues/1979))
- **api:** answer a change or removal with its operation
  ([#1970](https://github.com/zgeoff/impz/issues/1970))
- **api:** imps.start, imps.wake, imps.sleep and imps.stop no longer answer with the imp. Read it
  from result, after the operation has succeeded.
- **daemon:** list the addresses of an imp, each with its kind
  ([#1957](https://github.com/zgeoff/impz/issues/1957))
- **daemon:** say why an imp is awake and when it booted cold
  ([#1953](https://github.com/zgeoff/impz/issues/1953))
- **api:** list what a caller may do with an imp
  ([#1950](https://github.com/zgeoff/impz/issues/1950))
- **daemon:** remove the unused zfs send and receive
  ([#1938](https://github.com/zgeoff/impz/issues/1938))
- **daemon:** say when a move hides the imp that a call wants
  ([#1935](https://github.com/zgeoff/impz/issues/1935))
- **daemon:** hide image builders from the imps calls
  ([#1930](https://github.com/zgeoff/impz/issues/1930))
- **daemon:** audit.list and audit.refused name an imp in a project as project/name in the field
  imp, and its identity token does so in the claim imp_name. Both held the bare name.
- **daemon:** a program that requires the broker is refused with BROKER_NOT_READY in place of
  PRECONDITION_FAILED with the reason broker_not_ready. The message holds the reason.
- **daemon:** moves.send answers a ticket, moves.status reads it, and `impz explain` shows the phase
  of a move and its reason.
- **daemon:** let telemetry take its own samples
  ([#1909](https://github.com/zgeoff/impz/issues/1909))
- **daemon:** let the broker answer its audit calls
  ([#1870](https://github.com/zgeoff/impz/issues/1870))
- **daemon:** move tunnels onto the core and the services
  ([#1873](https://github.com/zgeoff/impz/issues/1873))
- **daemon:** in system.info, public.records is { live, error, nextAt }.
- **daemon:** a NOT_FOUND refusal can name the kind "trusted host"
- **daemon:** answer forks in their own feature
  ([#1849](https://github.com/zgeoff/impz/issues/1849))
- **daemon:** say which connections a policy leaves open
  ([#1855](https://github.com/zgeoff/impz/issues/1855))
- **daemon:** give tailnet names a part of their own
  ([#1845](https://github.com/zgeoff/impz/issues/1845))
- **daemon:** a build that fails in its helper answers BUILD_FAILED with status 422.
- **daemon:** keep an imp's totals over a restart of impd
  ([#1810](https://github.com/zgeoff/impz/issues/1810))
- **daemon:** take a grant from an imp that is moving
  ([#1807](https://github.com/zgeoff/impz/issues/1807))
- **daemon:** give the watchdog its own folder ([#1788](https://github.com/zgeoff/impz/issues/1788))
- events.stream and events.list need after. Call events.snapshot for the imps and the position to go
  on from. A Reset ends the stream, and is the one event of a page.
- **daemon:** run an api create as one stored operation
  ([#1748](https://github.com/zgeoff/impz/issues/1748))

### Features

- answer whether an imp fits a host ([#1750](https://github.com/zgeoff/impz/issues/1750))
  ([1ffa2ec](https://github.com/zgeoff/impz/commit/1ffa2eca58edf9727e31e41140f96e2e7c69b863))
- **api:** answer a backup or a clean-up with its operation
  ([#2021](https://github.com/zgeoff/impz/issues/2021))
  ([733f599](https://github.com/zgeoff/impz/commit/733f599db7f7fe30d0feb3ddef179c86c50b6fb8))
- **api:** answer a change or removal with its operation
  ([#1970](https://github.com/zgeoff/impz/issues/1970))
  ([ce0246b](https://github.com/zgeoff/impz/commit/ce0246bef6c9c17c9545af9be433f40749f0f9dd))
- **api:** answer a checkpoint or restore with its operation
  ([#1979](https://github.com/zgeoff/impz/issues/1979))
  ([9798387](https://github.com/zgeoff/impz/commit/9798387d0df12cf5747d0b0c35fc560e137ba3d2))
- **api:** answer a create and a resize with their operations
  ([#2017](https://github.com/zgeoff/impz/issues/2017))
  ([8871586](https://github.com/zgeoff/impz/commit/8871586d6ee5c0b1553ae1b880ee749722cd2acb))
- **api:** answer a fork with its operation ([#1985](https://github.com/zgeoff/impz/issues/1985))
  ([e3b2168](https://github.com/zgeoff/impz/commit/e3b21688de273e8d0b605e17eacb1dcb867e735c))
- **api:** answer a move with its ticket ([#2016](https://github.com/zgeoff/impz/issues/2016))
  ([edf85c4](https://github.com/zgeoff/impz/commit/edf85c4dfaeb110a7207aeeab8738c0e6526c3ac))
- **api:** answer a start, sleep and stop with its operation
  ([#1962](https://github.com/zgeoff/impz/issues/1962))
  ([bf6a5f3](https://github.com/zgeoff/impz/commit/bf6a5f3405d4fbb1813ccb944b461b819e06c998))
- **api:** give every id on the wire one spelling
  ([#2032](https://github.com/zgeoff/impz/issues/2032))
  ([18d2d61](https://github.com/zgeoff/impz/commit/18d2d61e08d5ad0693e3b114e4fdfb9fa74d7ba7))
- **api:** give the memory ceiling, backup and cpu of each imp
  ([#2011](https://github.com/zgeoff/impz/issues/2011))
  ([e9fab98](https://github.com/zgeoff/impz/commit/e9fab982e11b0199e023ee6ec547f3f23cd47994))
- **api:** list what a caller may do with an imp
  ([#1950](https://github.com/zgeoff/impz/issues/1950))
  ([c689aab](https://github.com/zgeoff/impz/commit/c689aabcdae482b54d18db05fd79677bd09cf306))
- **api:** make a template with a call of its own
  ([#2000](https://github.com/zgeoff/impz/issues/2000))
  ([902c006](https://github.com/zgeoff/impz/commit/902c006d4c7ee88c7ec2eb33a5c1578481bd8135))
- **api:** make an event position name its log ([#2037](https://github.com/zgeoff/impz/issues/2037))
  ([bfd6335](https://github.com/zgeoff/impz/commit/bfd633518e0859d8ca4ba3121f298f4e1cf9311d))
- **checkpoints:** make checkpoint capture durable
  ([#1721](https://github.com/zgeoff/impz/issues/1721))
  ([bc074b1](https://github.com/zgeoff/impz/commit/bc074b1c96e1d6e95f82933a341a961323b8d422))
- **daemon:** add artifact arrival storage ([#1712](https://github.com/zgeoff/impz/issues/1712))
  ([d77f3a1](https://github.com/zgeoff/impz/commit/d77f3a110eb90decbded0beddf8790b889a2e44d))
- **daemon:** add move tickets with phases ([#1881](https://github.com/zgeoff/impz/issues/1881))
  ([84afb5a](https://github.com/zgeoff/impz/commit/84afb5a1c9d31f04eccdf2e1cefff879f281a279))
- **daemon:** answer forks in their own feature
  ([#1849](https://github.com/zgeoff/impz/issues/1849))
  ([6507239](https://github.com/zgeoff/impz/commit/6507239c491ed7d525e77a1e7212d25681410d7b))
- **daemon:** answer the checkpoint calls in their feature
  ([#1830](https://github.com/zgeoff/impz/issues/1830))
  ([efc4e01](https://github.com/zgeoff/impz/commit/efc4e010e25a22ca7da4faecf3de80c50d71f6d0))
- **daemon:** ask impd's parts around each start and free slot
  ([#1814](https://github.com/zgeoff/impz/issues/1814))
  ([885bded](https://github.com/zgeoff/impz/commit/885bded918adc65128fd967eda5642709958aaad))
- **daemon:** charge host memory by vm ([#1739](https://github.com/zgeoff/impz/issues/1739))
  ([daa27aa](https://github.com/zgeoff/impz/commit/daa27aa1a67c29c42ee952dae9cc1164bba00844))
- **daemon:** end a failed build with its step and last lines
  ([#1811](https://github.com/zgeoff/impz/issues/1811))
  ([4819a5a](https://github.com/zgeoff/impz/commit/4819a5af96679b69c458f95bc6e8555c78d72f0e))
- **daemon:** end a guest's broker connections when it stops
  ([#1877](https://github.com/zgeoff/impz/issues/1877))
  ([b45412c](https://github.com/zgeoff/impz/commit/b45412c5a4f17591d67cf41ff4295c0ceca87559))
- **daemon:** enforce and recover imp claims ([#1705](https://github.com/zgeoff/impz/issues/1705))
  ([4a15ef6](https://github.com/zgeoff/impz/commit/4a15ef6b8d972a99a4d947682fce80e229cac85b))
- **daemon:** export telemetry from a stored place in the log
  ([#1804](https://github.com/zgeoff/impz/issues/1804))
  ([e1caf18](https://github.com/zgeoff/impz/commit/e1caf183eb88c103e69d06fc928275b1193b6498))
- **daemon:** find imps by label and report ports it can't open
  ([#1835](https://github.com/zgeoff/impz/issues/1835))
  ([0a72f37](https://github.com/zgeoff/impz/commit/0a72f37f5dff4432eca5ae025ca4fdca833dd3c6))
- **daemon:** give a moved imp its grants as it is made
  ([#1812](https://github.com/zgeoff/impz/issues/1812))
  ([0a2e77e](https://github.com/zgeoff/impz/commit/0a2e77e50f285f6dc6d7ccbd48335d89a63ba86d))
- **daemon:** give every new imp an identity of its own
  ([#2003](https://github.com/zgeoff/impz/issues/2003))
  ([1a6053f](https://github.com/zgeoff/impz/commit/1a6053fa9393d6df8eb4bfcaff1fb1ac8340e7e4))
- **daemon:** give host warnings a code in system.info
  ([#1785](https://github.com/zgeoff/impz/issues/1785))
  ([aaee934](https://github.com/zgeoff/impz/commit/aaee93455386493b3cebab767b19a5e17db2c794))
- **daemon:** give public exposure a table of its own
  ([#1852](https://github.com/zgeoff/impz/issues/1852))
  ([9fd4fde](https://github.com/zgeoff/impz/commit/9fd4fde68422c835f31d624e47d89107d3bdfe5b))
- **daemon:** give the broker's refusal a code of its own
  ([#1892](https://github.com/zgeoff/impz/issues/1892))
  ([98385d6](https://github.com/zgeoff/impz/commit/98385d6a7f3a51509c4d32da4bb282d427952b32))
- **daemon:** give what an imp's disk takes as one figure
  ([#1997](https://github.com/zgeoff/impz/issues/1997))
  ([c428f4e](https://github.com/zgeoff/impz/commit/c428f4ee359d5f8afa3182ae0593cd50743c2e8f))
- **daemon:** hand the broker a finished credential
  ([#1813](https://github.com/zgeoff/impz/issues/1813))
  ([3de06e4](https://github.com/zgeoff/impz/commit/3de06e42c8415e20f18dd84773185b652c65dc45))
- **daemon:** hide image builders from the imps calls
  ([#1930](https://github.com/zgeoff/impz/issues/1930))
  ([cb660e3](https://github.com/zgeoff/impz/commit/cb660e32e086abebd0f41e3b1c0bdae6fa49ce9a))
- **daemon:** hold an image's files only while a disk needs them
  ([#1801](https://github.com/zgeoff/impz/issues/1801))
  ([b2cb57c](https://github.com/zgeoff/impz/commit/b2cb57ccc81d155dba144b0212ec4610d8bbdc4e))
- **daemon:** install the broker's certificate at a start
  ([#1891](https://github.com/zgeoff/impz/issues/1891))
  ([b2c71b8](https://github.com/zgeoff/impz/commit/b2c71b8662d215bfc455cea8385d27bf5abdeef1))
- **daemon:** keep a hung guest's memory as its imp's files
  ([#1884](https://github.com/zgeoff/impz/issues/1884))
  ([f11898c](https://github.com/zgeoff/impz/commit/f11898c65d8aad1c0bde20f4158885de1fc2c7a3))
- **daemon:** keep a removed imp's audit by label and owner
  ([#1819](https://github.com/zgeoff/impz/issues/1819))
  ([f04a901](https://github.com/zgeoff/impz/commit/f04a901908ab65b87946adf00ece791a23c054a1))
- **daemon:** keep an ended session ended after a restart
  ([#1829](https://github.com/zgeoff/impz/issues/1829))
  ([8f0bbcd](https://github.com/zgeoff/impz/commit/8f0bbcd5a1113208fb31c5b6903a93ecf1897b56))
- **daemon:** keep an imp's totals over a restart of impd
  ([#1810](https://github.com/zgeoff/impz/issues/1810))
  ([c0a93af](https://github.com/zgeoff/impz/commit/c0a93af34b982b9bd80d769fdff45c8e4784bde2))
- **daemon:** keep checkpoint ids in a restore ([#1841](https://github.com/zgeoff/impz/issues/1841))
  ([f349eb8](https://github.com/zgeoff/impz/commit/f349eb8f821db53ab727048f08d2b187e4bc4244))
- **daemon:** keep checkpoints and pins under their own holds
  ([#1842](https://github.com/zgeoff/impz/issues/1842))
  ([f50f435](https://github.com/zgeoff/impz/commit/f50f435597c8eb0e9c5f830331bb958aba178d87))
- **daemon:** keep image names and aliases in rows of their own
  ([#1787](https://github.com/zgeoff/impz/issues/1787))
  ([76ddd29](https://github.com/zgeoff/impz/commit/76ddd29657f69e80143fc1dfa9d399b8ea8a6fa4))
- **daemon:** let a restored copy share its checkpoint files
  ([#2015](https://github.com/zgeoff/impz/issues/2015))
  ([e0b9e6d](https://github.com/zgeoff/impz/commit/e0b9e6d24e765089690c56ee204ca916087d145e))
- **daemon:** let each part report its own gauges
  ([#1899](https://github.com/zgeoff/impz/issues/1899))
  ([201ea5b](https://github.com/zgeoff/impz/commit/201ea5b21ac16385a8cc7a0545b5b2a9365a3216))
- **daemon:** list the addresses of an imp, each with its kind
  ([#1957](https://github.com/zgeoff/impz/issues/1957))
  ([176291d](https://github.com/zgeoff/impz/commit/176291d6c77886bbb65bf783a1f12aac6fa97d76))
- **daemon:** make a moved imp with the one create
  ([#1774](https://github.com/zgeoff/impz/issues/1774))
  ([11541a7](https://github.com/zgeoff/impz/commit/11541a7557bd30c24084c6c5082d3ae1c90ff72a))
- **daemon:** make a restored imp with the one create
  ([#1773](https://github.com/zgeoff/impz/issues/1773))
  ([82b76b4](https://github.com/zgeoff/impz/commit/82b76b4f32966f8ae5f05b98892a6a19983c76e3))
- **daemon:** make templates in a feature of their own
  ([#1795](https://github.com/zgeoff/impz/issues/1795))
  ([899c244](https://github.com/zgeoff/impz/commit/899c24468e7a92131a5e1131da10bfd377cfefd7))
- **daemon:** migrate artifact tags to labelled file holds
  ([#1699](https://github.com/zgeoff/impz/issues/1699))
  ([e1c2a4c](https://github.com/zgeoff/impz/commit/e1c2a4c6795b473293058a36c326733badca04e7))
- **daemon:** migrate guest services to feature ownership
  ([#1735](https://github.com/zgeoff/impz/issues/1735))
  ([9fa4539](https://github.com/zgeoff/impz/commit/9fa4539276c1994b4c1952b6490c65a8d40b390a))
- **daemon:** name the project in identity tokens and audits
  ([#1896](https://github.com/zgeoff/impz/issues/1896))
  ([4db5544](https://github.com/zgeoff/impz/commit/4db55445531c9aedfbf0784ab552c8a5a924614c))
- **daemon:** refuse a create when the image's files are gone
  ([#1779](https://github.com/zgeoff/impz/issues/1779))
  ([774f280](https://github.com/zgeoff/impz/commit/774f2809325cd87ce0a0874ae207f3aee96329e9))
- **daemon:** register part-owned migrations ([#1726](https://github.com/zgeoff/impz/issues/1726))
  ([17a632e](https://github.com/zgeoff/impz/commit/17a632e7f6e8984f2a77e38383b05333655a5eab))
- **daemon:** run an api create as one stored operation
  ([#1748](https://github.com/zgeoff/impz/issues/1748))
  ([b6a94a0](https://github.com/zgeoff/impz/commit/b6a94a0231433f9df3c6f52d09c500e286653586))
- **daemon:** say when a move hides the imp that a call wants
  ([#1935](https://github.com/zgeoff/impz/issues/1935))
  ([8d25944](https://github.com/zgeoff/impz/commit/8d259442a2a098593c443f07c20e535b21ce3182))
- **daemon:** say which connections a policy leaves open
  ([#1855](https://github.com/zgeoff/impz/issues/1855))
  ([be950fb](https://github.com/zgeoff/impz/commit/be950fbd96502b05a95c07b655cba6b3910043d1))
- **daemon:** say why an imp is awake and when it booted cold
  ([#1953](https://github.com/zgeoff/impz/issues/1953))
  ([db969d0](https://github.com/zgeoff/impz/commit/db969d0a78b53a3091ec1e980e1031255a858780))
- **daemon:** send an imp to another host by ticket
  ([#1913](https://github.com/zgeoff/impz/issues/1913))
  ([4a45c17](https://github.com/zgeoff/impz/commit/4a45c17ddfd03bf2d0286a453e2936e8e592ce66))
- **daemon:** serve mcp and the oauth pages from their parts
  ([#1843](https://github.com/zgeoff/impz/issues/1843))
  ([cf28474](https://github.com/zgeoff/impz/commit/cf284749234cd5ceb8d99ac5e34f51a5ecf074d8))
- **daemon:** show the certificate's state in host info
  ([#1888](https://github.com/zgeoff/impz/issues/1888))
  ([cd5c22f](https://github.com/zgeoff/impz/commit/cd5c22fd7f685ff9937f6666a2b0eff02be1cdd8))
- **daemon:** take a grant from an imp that is moving
  ([#1807](https://github.com/zgeoff/impz/issues/1807))
  ([fd56271](https://github.com/zgeoff/impz/commit/fd56271741dd23422cc35c07a3f8b9c2bfd12aac))
- **daemon:** take an imp from another host by ticket
  ([#1894](https://github.com/zgeoff/impz/issues/1894))
  ([a935f01](https://github.com/zgeoff/impz/commit/a935f01925d18133729d0a9d745dbf7f56541d81))
- **daemon:** tell a client when an imp leaves or enters sight
  ([#1770](https://github.com/zgeoff/impz/issues/1770))
  ([b896d41](https://github.com/zgeoff/impz/commit/b896d41221a0110402b2796132321016745f4c1c))
- **daemon:** track disk changes and preserve host fault holds
  ([#1687](https://github.com/zgeoff/impz/issues/1687))
  ([9533419](https://github.com/zgeoff/impz/commit/95334193f95e4f6a920e95ff8c077f3b8a220909))
- **daemon:** warn when no backup works for two intervals
  ([#1834](https://github.com/zgeoff/impz/issues/1834))
  ([c3a5217](https://github.com/zgeoff/impz/commit/c3a5217d49af76d26394991c641686905597b389))
- **daemon:** write backups in the new form with their parts
  ([#1775](https://github.com/zgeoff/impz/issues/1775))
  ([3e050e9](https://github.com/zgeoff/impz/commit/3e050e9e0717d6e3da9472ec0e4ce7797c4a8424))
- **dashboard:** find a create again after a break
  ([#1838](https://github.com/zgeoff/impz/issues/1838))
  ([fafcd60](https://github.com/zgeoff/impz/commit/fafcd603f1d86eec573b8c8b34edda757b142f0e))
- **db:** stage nullable imp claim storage ([#1691](https://github.com/zgeoff/impz/issues/1691))
  ([137ee40](https://github.com/zgeoff/impz/commit/137ee403b561dfedd9a18dc7d794ac88b535fc53))
- **deploy:** refuse an upgrade while a move is open
  ([#1780](https://github.com/zgeoff/impz/issues/1780))
  ([70d5498](https://github.com/zgeoff/impz/commit/70d5498383b36087547a6e1d41a4477f58da1471))
- give the event snapshot a call of its own ([#1771](https://github.com/zgeoff/impz/issues/1771))
  ([bb5dba6](https://github.com/zgeoff/impz/commit/bb5dba684e03da51107c7e65171876a413ca6717))
- **images:** manage image holds through saved files
  ([#1720](https://github.com/zgeoff/impz/issues/1720))
  ([24c8278](https://github.com/zgeoff/impz/commit/24c82781f157f713fb929683a05cdd373099b147))
- **mcp:** wait for any change with operation_wait
  ([#2024](https://github.com/zgeoff/impz/issues/2024))
  ([3233ea7](https://github.com/zgeoff/impz/commit/3233ea7245fc4bcfcf9a5553f99f49aaafae7737))
- preserve checkpoint identity through moves and backups
  ([#1665](https://github.com/zgeoff/impz/issues/1665))
  ([e173e6b](https://github.com/zgeoff/impz/commit/e173e6bc5c3524ae50b4b7defad40444636427e4))
- recover disk growth and measure imp disks at startup
  ([#1681](https://github.com/zgeoff/impz/issues/1681))
  ([b6f2c40](https://github.com/zgeoff/impz/commit/b6f2c40dbf69e7c6436ad8c694cee1312c9f3fd1))
- recover stored checkpoint restores after interruption
  ([#1666](https://github.com/zgeoff/impz/issues/1666))
  ([1fb6dce](https://github.com/zgeoff/impz/commit/1fb6dcea4a89d81c351190bbf866550c2ec2e92e))
- recover watchdog snapshots and cold restarts ([#1679](https://github.com/zgeoff/impz/issues/1679))
  ([d23f7b5](https://github.com/zgeoff/impz/commit/d23f7b52efbce828cd40b284d051001b425008e3))
- resume interrupted imp removals under their turns
  ([#1683](https://github.com/zgeoff/impz/issues/1683))
  ([b231f87](https://github.com/zgeoff/impz/commit/b231f878f91a392e990cc936a19c3d72af55a02c))
- stage checkpoint disks by operation and verify swaps on replay
  ([#1662](https://github.com/zgeoff/impz/issues/1662))
  ([261c1a4](https://github.com/zgeoff/impz/commit/261c1a47ee6a5693a5d05b6cb7b3b890131a62a9))
- start and follow durable checkpoint restores ([#1673](https://github.com/zgeoff/impz/issues/1673))
  ([b19287b](https://github.com/zgeoff/impz/commit/b19287bc9f83a33cb9c1e28ae25f179a1dd96b03))
- **storage:** finish saved files and streams ([#1719](https://github.com/zgeoff/impz/issues/1719))
  ([a3a51ab](https://github.com/zgeoff/impz/commit/a3a51ab85b8f77f6484afe51ada80a47f480ae9a))
- store stops and commit lease releases with imp state
  ([#1676](https://github.com/zgeoff/impz/issues/1676))
  ([b58b769](https://github.com/zgeoff/impz/commit/b58b769ece6ddd9949633da58e5a14d102043b46))

### Bug Fixes

- **api:** preserve shared refusals when leases are omitted
  ([#1713](https://github.com/zgeoff/impz/issues/1713))
  ([247c55c](https://github.com/zgeoff/impz/commit/247c55c7c39ab4a8fb70fc9b2b30f48c6327f41d))
- **ci:** isolate move receive restart trials ([#1692](https://github.com/zgeoff/impz/issues/1692))
  ([b754b7e](https://github.com/zgeoff/impz/commit/b754b7e42924224d534fe5d8d37c97c566adf5ce))
- **ci:** isolate the disk fork kill trials from unit workers
  ([a94aeb6](https://github.com/zgeoff/impz/commit/a94aeb6e67753cc141ade5926191130d55e44186))
- **ci:** run the heavy unit files in two processes
  ([fa42524](https://github.com/zgeoff/impz/commit/fa42524c19d07893c71097bd7706965fd822d07c))
- **ci:** steady the unit memory, image push and memory journey
  ([1b867df](https://github.com/zgeoff/impz/commit/1b867dfc4783635dc1368e7cf9c63e07e704b524))
- **client:** publish the internal entry @impz/testing imports
  ([2776b1e](https://github.com/zgeoff/impz/commit/2776b1e6708f960412353628d55fea922d706b5c))
- **client:** take the internal entry out of the package again
  ([#1982](https://github.com/zgeoff/impz/issues/1982))
  ([a6ef0d3](https://github.com/zgeoff/impz/commit/a6ef0d39ed9e27d043d729a40e3896a52b9f674c))
- **cli:** name a destroyed imp in a lost reverse forward
  ([#1986](https://github.com/zgeoff/impz/issues/1986))
  ([c0c9323](https://github.com/zgeoff/impz/commit/c0c932312753a9077253fe6ee2323642aa4f0f84))
- **cli:** support builds without leases ([#1716](https://github.com/zgeoff/impz/issues/1716))
  ([6ea731e](https://github.com/zgeoff/impz/commit/6ea731e9babedc5476c4b0dd49e2a24a0fe97597))
- **daemon:** boot cold from used memory on an old database copy
  ([#1847](https://github.com/zgeoff/impz/issues/1847))
  ([8fc153a](https://github.com/zgeoff/impz/commit/8fc153ac023c9471f8eea68f59e911f188996758))
- **daemon:** bring back every image name from a backup
  ([#1827](https://github.com/zgeoff/impz/issues/1827))
  ([99a96df](https://github.com/zgeoff/impz/commit/99a96dff5ba5e576cc3abd514a6028820f52189d))
- **daemon:** carry an imp's boot history through a move
  ([#1926](https://github.com/zgeoff/impz/issues/1926))
  ([0bfb1de](https://github.com/zgeoff/impz/commit/0bfb1de20282f311cd59eb1d8da55d78ecbe8e92))
- **daemon:** check the caller again once the imp is running
  ([#1742](https://github.com/zgeoff/impz/issues/1742))
  ([edfe4e4](https://github.com/zgeoff/impz/commit/edfe4e46d1ff7b34366ee8ea97248af451454aaa))
- **daemon:** check the write-ahead log before startup
  ([#1912](https://github.com/zgeoff/impz/issues/1912))
  ([e81d9d9](https://github.com/zgeoff/impz/commit/e81d9d93039b738ebd40a5cf10bcba52eea504a5))
- **daemon:** commit optional sleep hooks with sleep state
  ([#1697](https://github.com/zgeoff/impz/issues/1697))
  ([d5afeae](https://github.com/zgeoff/impz/commit/d5afeae21e2f2eb60ef4403f8160ce04c96d18af))
- **daemon:** count a silence anew once somebody has the imp
  ([#1869](https://github.com/zgeoff/impz/issues/1869))
  ([8901f21](https://github.com/zgeoff/impz/commit/8901f21a6f38bed1c9a58c009f4170d7851ba4c7))
- **daemon:** count no claimed imp as one the governor can sleep
  ([#1765](https://github.com/zgeoff/impz/issues/1765))
  ([9fb9418](https://github.com/zgeoff/impz/commit/9fb94182349feea32c0074f09559801f93b4fa2c))
- **daemon:** end a build upload when its session logs out
  ([#1858](https://github.com/zgeoff/impz/issues/1858))
  ([7c39a12](https://github.com/zgeoff/impz/commit/7c39a128c59a70c4941877bf3bf7075845430351))
- **daemon:** end a build's helper when its client leaves early
  ([#1808](https://github.com/zgeoff/impz/issues/1808))
  ([7b75453](https://github.com/zgeoff/impz/commit/7b75453558afdf5bcb14c06c26664cc576edb572))
- **daemon:** end a log follow when its token goes
  ([39eee53](https://github.com/zgeoff/impz/commit/39eee5309e9f1cfb6270e30f94851dfb76b0a52e))
- **daemon:** evict unused images whatever fills the disk
  ([#1689](https://github.com/zgeoff/impz/issues/1689))
  ([9540c07](https://github.com/zgeoff/impz/commit/9540c075bfab95e1c4f61031ba72eae156fef0d8))
- **daemon:** file a broker audit row under the imp's project now
  ([#1793](https://github.com/zgeoff/impz/issues/1793))
  ([76867af](https://github.com/zgeoff/impz/commit/76867af76b3dedf408088081f5d4543091c76e41))
- **daemon:** find an image again when it goes during a create
  ([#2018](https://github.com/zgeoff/impz/issues/2018))
  ([6628484](https://github.com/zgeoff/impz/commit/662848423a5a347d197e7df322f337ee220a97b1))
- **daemon:** finish the session logs before impd stops
  ([#1862](https://github.com/zgeoff/impz/issues/1862))
  ([cd2fd3e](https://github.com/zgeoff/impz/commit/cd2fd3e3bb406ce088ce48fc95e5ba0f4574a345))
- **daemon:** go on with cut work after a stop ([#1882](https://github.com/zgeoff/impz/issues/1882))
  ([709788b](https://github.com/zgeoff/impz/commit/709788b0380d84c036540dcf2cdb0abb77aa0e6d))
- **daemon:** keep a template's zfs disk when its image goes
  ([#1794](https://github.com/zgeoff/impz/issues/1794))
  ([0364044](https://github.com/zgeoff/impz/commit/03640447896618b746928e460e2d0b748165e384))
- **daemon:** keep lease fixtures with their owner
  ([#1728](https://github.com/zgeoff/impz/issues/1728))
  ([5c2d9b2](https://github.com/zgeoff/impz/commit/5c2d9b241b02061a1b4ecbe502e39e72ad03af47))
- **daemon:** keep one row in the event log for each fact
  ([#1977](https://github.com/zgeoff/impz/issues/1977))
  ([e98a454](https://github.com/zgeoff/impz/commit/e98a4541500d11f0d9efc749fc7fa90518ffd112))
- **daemon:** let an imp sleep after a restore on zfs
  ([#2030](https://github.com/zgeoff/impz/issues/2030))
  ([973683c](https://github.com/zgeoff/impz/commit/973683cda550b6049d1727ed12a98a9a4d68540a))
- **daemon:** name no hidden imp in a refused create
  ([#1755](https://github.com/zgeoff/impz/issues/1755))
  ([c2c4a53](https://github.com/zgeoff/impz/commit/c2c4a532e0a4214ccad446a95b24627f3a8c4717))
- **daemon:** name the unknown table when impd refuses to start
  ([#1741](https://github.com/zgeoff/impz/issues/1741))
  ([99903fd](https://github.com/zgeoff/impz/commit/99903fd1920f51d379bb2a2b9dd006b247336154))
- **daemon:** name unfinished work before a stop returns
  ([#1762](https://github.com/zgeoff/impz/issues/1762))
  ([6392e18](https://github.com/zgeoff/impz/commit/6392e18f536704e90f3f85404e985ad128386566))
- **daemon:** pull again when a builder pull fails to copy a blob
  ([9c9c4d7](https://github.com/zgeoff/impz/commit/9c9c4d77ad03aebc9295c1fc99da73310ca1bd1a))
- **daemon:** recover interrupted vm launches during exec
  ([#1715](https://github.com/zgeoff/impz/issues/1715))
  ([42e8e4f](https://github.com/zgeoff/impz/commit/42e8e4f5865ac8a62daf1bf9d3ff6722619a8888))
- **daemon:** refuse a waiting write whose oauth grant ended
  ([#1833](https://github.com/zgeoff/impz/issues/1833))
  ([a00e583](https://github.com/zgeoff/impz/commit/a00e583637d3bf42b7610c4623f1572676b6ba87))
- **daemon:** refuse an image add whose reference gives no name
  ([#2054](https://github.com/zgeoff/impz/issues/2054))
  ([9e960e9](https://github.com/zgeoff/impz/commit/9e960e9980de48c6081e358a7f06e498679b8da9))
- **daemon:** refuse an ssh login whose signature check fails
  ([#1875](https://github.com/zgeoff/impz/issues/1875))
  ([1fcb62a](https://github.com/zgeoff/impz/commit/1fcb62a5b520c9ac070b4d87265e96e53253e45c))
- **daemon:** refuse newer databases before startup cleanup
  ([#1709](https://github.com/zgeoff/impz/issues/1709))
  ([3157435](https://github.com/zgeoff/impz/commit/31574359c88c8ced35b6c9ada192afd7613d7473))
- **daemon:** reject stale vm end reports ([#1693](https://github.com/zgeoff/impz/issues/1693))
  ([87846ec](https://github.com/zgeoff/impz/commit/87846ec74ebebd9ca90243ad3769d7010f8845df))
- **daemon:** remember for ever which imps a host handed over
  ([#1959](https://github.com/zgeoff/impz/issues/1959))
  ([ac348d6](https://github.com/zgeoff/impz/commit/ac348d6b8dac99ad1081a506e7e6f018c4632a52))
- **daemon:** require declared imp field providers at startup
  ([#1700](https://github.com/zgeoff/impz/issues/1700))
  ([5a03862](https://github.com/zgeoff/impz/commit/5a03862b065dae5e47ca17b2fdbfce40dce01934))
- **daemon:** restore the client import in the impd test
  ([574a9d7](https://github.com/zgeoff/impz/commit/574a9d7a606c03fb238124f816e44e51c066a278))
- **daemon:** stop builder removal retries once impd stops
  ([8d3ece6](https://github.com/zgeoff/impz/commit/8d3ece6a8563292356f2c77272225783a6e84710))
- **daemon:** support builds without commands ([#1730](https://github.com/zgeoff/impz/issues/1730))
  ([aab47fb](https://github.com/zgeoff/impz/commit/aab47fbc830a0c352e3c90b3fb7c4495bda1a3f1))
- **deploy:** name restore-db.sh in upgrade.sh's rollback line
  ([#2036](https://github.com/zgeoff/impz/issues/2036))
  ([bdafce2](https://github.com/zgeoff/impz/commit/bdafce2d7262c57a4a8a90424f207bd413c02418))
- **deps:** keep a shared mcp sign-in alive ([#2070](https://github.com/zgeoff/impz/issues/2070))
  ([2177903](https://github.com/zgeoff/impz/commit/21779035c877ec71cfe08fabc7727e85d4eec0d4))
- **deps:** update minimatch to fix an audit advisory
  ([be83544](https://github.com/zgeoff/impz/commit/be8354403d4db499b046c6c472621d4ae7b7d9cd))
- **deps:** update node-forge to fix advisories
  ([#1690](https://github.com/zgeoff/impz/issues/1690))
  ([5bf8e02](https://github.com/zgeoff/impz/commit/5bf8e02dabdb0bd140a02d8d4e6dd1817f69c3f9))
- **host:** retry a registry dial that times out in oci-fetch
  ([6121f36](https://github.com/zgeoff/impz/commit/6121f3663ae796196ca787ac19143afcffa95df7))
- **mcp:** load the packed @impz/testing beside the published client
  ([#1975](https://github.com/zgeoff/impz/issues/1975))
  ([0cdad8e](https://github.com/zgeoff/impz/commit/0cdad8e0043cb725a59e97da7a24115ff7a6d672))
- **testing:** dispatch pending signals before bootstrap advances
  ([#1710](https://github.com/zgeoff/impz/issues/1710))
  ([7fd9a1f](https://github.com/zgeoff/impz/commit/7fd9a1f6c17bf89bf1890e395137abffade35fa3))
- **testing:** let stub agents outlive a client that hangs up
  ([f46897a](https://github.com/zgeoff/impz/commit/f46897ad272e6a6983b91c3465d4e14fe1928b73))
- **testing:** release interrupted daemons and test contexts
  ([#1908](https://github.com/zgeoff/impz/issues/1908))
  ([8d3a749](https://github.com/zgeoff/impz/commit/8d3a74905d379abd45a89f7fb0c8acb1e4082865))
- **tunnels:** require stable ownership of reverse forwards
  ([#1682](https://github.com/zgeoff/impz/issues/1682))
  ([93c661f](https://github.com/zgeoff/impz/commit/93c661ffad5ffdd7a6981c4394085eeeebcb7850))

### Code Refactoring

- **daemon:** give tailnet names a part of their own
  ([#1845](https://github.com/zgeoff/impz/issues/1845))
  ([5ecb566](https://github.com/zgeoff/impz/commit/5ecb5665fb7264490346f44e4ed5e8ccebfe6340))
- **daemon:** give the watchdog its own folder ([#1788](https://github.com/zgeoff/impz/issues/1788))
  ([fe7fde5](https://github.com/zgeoff/impz/commit/fe7fde5809fa3de35d65c424e1819d408202d603))
- **daemon:** keep trusted hosts in the moves feature
  ([#1863](https://github.com/zgeoff/impz/issues/1863))
  ([1fff47b](https://github.com/zgeoff/impz/commit/1fff47b78cee6d9b17a6db23173194717ae21313))
- **daemon:** let telemetry take its own samples
  ([#1909](https://github.com/zgeoff/impz/issues/1909))
  ([07c15e9](https://github.com/zgeoff/impz/commit/07c15e9a3d25bd55de4c8eccf894ab5cecd3e240))
- **daemon:** let the broker answer its audit calls
  ([#1870](https://github.com/zgeoff/impz/issues/1870))
  ([50655c4](https://github.com/zgeoff/impz/commit/50655c4813a62fd7d1f02ec9e58b6db535177e8e))
- **daemon:** move tunnels onto the core and the services
  ([#1873](https://github.com/zgeoff/impz/issues/1873))
  ([cf514d9](https://github.com/zgeoff/impz/commit/cf514d98866144a5c3edfdeea103ab87dbdbf19e))
- **daemon:** remove the unused zfs send and receive
  ([#1938](https://github.com/zgeoff/impz/issues/1938))
  ([415d8bc](https://github.com/zgeoff/impz/commit/415d8bcdab0b18eb21eaff45dcdfaee3b93aad6a))

## [9.0.0-rc.16](https://github.com/zgeoff/impz/compare/v9.0.0-rc.15...v9.0.0-rc.16) (2026-12-27)

### ⚠ BREAKING CHANGES

- **daemon:** share periodic guest activity readings
  ([#1653](https://github.com/zgeoff/impz/issues/1653))
- **daemon:** move leases and holds into one feature
  ([#1651](https://github.com/zgeoff/impz/issues/1651))

### Features

- **api:** generate the contract from part declarations
  ([#1631](https://github.com/zgeoff/impz/issues/1631))
  ([884fa71](https://github.com/zgeoff/impz/commit/884fa716e9d3e0e9018b8cc9f4f8afad8531268a))
- **core:** bind imp writes to the current transaction
  ([#1624](https://github.com/zgeoff/impz/issues/1624))
  ([d805b93](https://github.com/zgeoff/impz/commit/d805b932944332d1800b5447bda5bea89c74f2a7))
- **daemon:** apply one definition to each copy of an imp
  ([#1632](https://github.com/zgeoff/impz/issues/1632))
  ([e180986](https://github.com/zgeoff/impz/commit/e1809864e354b802184e40d0b7e73d456a22fb93))
- **daemon:** bind part procedures and tailor refusals to callers
  ([#1633](https://github.com/zgeoff/impz/issues/1633))
  ([ee5e8a0](https://github.com/zgeoff/impz/commit/ee5e8a01c86c220e6ff4eaf37f3861994c16925b))
- **daemon:** bound waits for imp and host answers
  ([#1637](https://github.com/zgeoff/impz/issues/1637))
  ([65c48f3](https://github.com/zgeoff/impz/commit/65c48f317f3211c44b74a1b838090e3449584a80))
- **daemon:** count guest uses before waiting for a wake
  ([#1625](https://github.com/zgeoff/impz/issues/1625))
  ([cd20bf7](https://github.com/zgeoff/impz/commit/cd20bf796bd9ded6a52f5807670e62c379db4a34))
- **daemon:** deliver imp changes after commit outside the writing turn
  ([#1647](https://github.com/zgeoff/impz/issues/1647))
  ([22d4a32](https://github.com/zgeoff/impz/commit/22d4a32ecf735fdd599729577a34693f6627893b))
- **daemon:** dispatch part routes and apply call limits
  ([#1634](https://github.com/zgeoff/impz/issues/1634))
  ([1e4f088](https://github.com/zgeoff/impz/commit/1e4f0880a6418b9a67fcbf492cfd231dd0d52e10))
- **daemon:** order startup and drain work on the first signal
  ([#1639](https://github.com/zgeoff/impz/issues/1639))
  ([4b977e5](https://github.com/zgeoff/impz/commit/4b977e59323c5b9a9dd7e172c4bdaa16c9e362df))
- **daemon:** protect imps while operations are parked
  ([#1614](https://github.com/zgeoff/impz/issues/1614))
  ([ccda8b3](https://github.com/zgeoff/impz/commit/ccda8b3e45b360d0db49750af1ddf09f889a8067))
- **daemon:** serialize imp turns and report nested waits
  ([#1621](https://github.com/zgeoff/impz/issues/1621))
  ([6826281](https://github.com/zgeoff/impz/commit/6826281b1dccb184aad4d050aa992268468ddae7))
- **daemon:** validate part registrations and seal feature folders
  ([#1626](https://github.com/zgeoff/impz/issues/1626))
  ([d9647e5](https://github.com/zgeoff/impz/commit/d9647e5c185ef4a81571ea52d122ea6fc094b759))
- **durable:** park unsettled work and protect final steps
  ([#1609](https://github.com/zgeoff/impz/issues/1609))
  ([b98807f](https://github.com/zgeoff/impz/commit/b98807f307af7b37f0f82b997ac4b0de08061bc4))
- **storage:** preserve disk stages while operations are open
  ([#1619](https://github.com/zgeoff/impz/issues/1619))
  ([20d59e2](https://github.com/zgeoff/impz/commit/20d59e215e27da14ab390c5ea4b61d543543775a))
- **testing:** preserve guest files and services across sleep and wake
  ([#1603](https://github.com/zgeoff/impz/issues/1603))
  ([959153b](https://github.com/zgeoff/impz/commit/959153bf43a94cd5d489de03ad99345ae41624b7))

### Bug Fixes

- **ci:** install the pinned pulumi cli through gh, by its sum
  ([158da2a](https://github.com/zgeoff/impz/commit/158da2a9c40ebb7e1610b712a60b81dfad9cef1f))
- **daemon:** keep imp lists and event snapshots read-only
  ([#1640](https://github.com/zgeoff/impz/issues/1640))
  ([832ba49](https://github.com/zgeoff/impz/commit/832ba497a7f226a948583ef6c3de2a7d0f73514b))
- **daemon:** preserve kernel fault holds when the host clock moves back
  ([#1657](https://github.com/zgeoff/impz/issues/1657))
  ([84064cf](https://github.com/zgeoff/impz/commit/84064cffe5860f0c2c5ecfbff38171b0c5a470ca))
- **daemon:** reject nested waits for imp turns
  ([#1636](https://github.com/zgeoff/impz/issues/1636))
  ([bb6b41d](https://github.com/zgeoff/impz/commit/bb6b41d3ca48b79ea30b235e3bf598613843fbdd))
- **generator:** check filters and refresh both schemas
  ([#1650](https://github.com/zgeoff/impz/issues/1650))
  ([2a556e6](https://github.com/zgeoff/impz/commit/2a556e62f5815257d03205b575b15c1777a6b180))
- **generator:** omit row mappings for empty table groups
  ([#1649](https://github.com/zgeoff/impz/issues/1649))
  ([de679de](https://github.com/zgeoff/impz/commit/de679de77abe92cb19a6772fcdf72cf417b437bd))
- **moves:** recheck offered grants before handover
  ([#1618](https://github.com/zgeoff/impz/issues/1618))
  ([315b3e1](https://github.com/zgeoff/impz/commit/315b3e115c62d37587b543f10b6b9d394191894c))
- **restore:** preserve handovers across database rollback
  ([#1615](https://github.com/zgeoff/impz/issues/1615))
  ([b56e39c](https://github.com/zgeoff/impz/commit/b56e39c59f29cfd0adb80e3e3527d89305fa74e1))
- **testing:** restore the package declaration build
  ([#1607](https://github.com/zgeoff/impz/issues/1607))
  ([93ca885](https://github.com/zgeoff/impz/commit/93ca88546f36c9fbab7c2970b8b97c310d50d5c9))
- **verify:** report the rejected scopes field ([#1623](https://github.com/zgeoff/impz/issues/1623))
  ([fbd9a86](https://github.com/zgeoff/impz/commit/fbd9a86e49c47d02213acbb0614bd9e324bba439))

### Code Refactoring

- **daemon:** move leases and holds into one feature
  ([#1651](https://github.com/zgeoff/impz/issues/1651))
  ([a984d73](https://github.com/zgeoff/impz/commit/a984d733dfa9c28c5342a5bd6e4ff67557fb1554))
- **daemon:** share periodic guest activity readings
  ([#1653](https://github.com/zgeoff/impz/issues/1653))
  ([2378ad2](https://github.com/zgeoff/impz/commit/2378ad24b04aef67c31553885bece5afb9e415d7))

## [9.0.0-rc.15](https://github.com/zgeoff/impz/compare/v9.0.0-rc.14...v9.0.0-rc.15) (2026-12-27)

### Bug Fixes

- **daemon:** reread the pool when a refusal's counts moved
  ([#1597](https://github.com/zgeoff/impz/issues/1597))
  ([17753f4](https://github.com/zgeoff/impz/commit/17753f47a40b4323b63aa8386cc41c42ab1d492f))

## [9.0.0-rc.14](https://github.com/zgeoff/impz/compare/v9.0.0-rc.13...v9.0.0-rc.14) (2026-12-26)

### Bug Fixes

- **db:** restart impd when its sqlite worker exits
  ([#1600](https://github.com/zgeoff/impz/issues/1600))
  ([0caf1e1](https://github.com/zgeoff/impz/commit/0caf1e1e2672260d12fbed6f14c51bded7d71a40))
- **vm:** cut sleep writes and move sqlite off the http thread
  ([#1598](https://github.com/zgeoff/impz/issues/1598))
  ([2dbfdbb](https://github.com/zgeoff/impz/commit/2dbfdbb7670f03e64ff408328cba13d345b038cc))

## [9.0.0-rc.13](https://github.com/zgeoff/impz/compare/v9.0.0-rc.12...v9.0.0-rc.13) (2026-12-26)

### Features

- **pulumi:** support access grants on tokens ([#1593](https://github.com/zgeoff/impz/issues/1593))
  ([9370411](https://github.com/zgeoff/impz/commit/9370411030aa303014d21205df682cfd0181fb4f))

### Bug Fixes

- **images:** copy the base image's licence notices from the repo
  ([76d78f8](https://github.com/zgeoff/impz/commit/76d78f8ecd21ba01a14f4a292d678bb08df51a92))

## [9.0.0-rc.12](https://github.com/zgeoff/impz/compare/v9.0.0-rc.11...v9.0.0-rc.12) (2026-12-25)

### Bug Fixes

- **deps:** update weekly updates ([#1494](https://github.com/zgeoff/impz/issues/1494))
  ([6ae1cb7](https://github.com/zgeoff/impz/commit/6ae1cb73776b1af5afc7cb3cc08e9d08166fda2f))

## [9.0.0-rc.11](https://github.com/zgeoff/impz/compare/v9.0.0-rc.10...v9.0.0-rc.11) (2026-12-25)

### Bug Fixes

- **daemon:** close a websocket client that outruns its service
  ([#1572](https://github.com/zgeoff/impz/issues/1572))
  ([13344eb](https://github.com/zgeoff/impz/commit/13344ebecf45d239b29502180927537617f78310))
- **daemon:** give a fork its source's http port
  ([#1579](https://github.com/zgeoff/impz/issues/1579))
  ([3724898](https://github.com/zgeoff/impz/commit/37248986b56b50ad821d68728dd1f37d423147e2))
- **daemon:** keep an imp's cpu settings through a restore
  ([#1571](https://github.com/zgeoff/impz/issues/1571))
  ([f73662d](https://github.com/zgeoff/impz/commit/f73662d959359f39e80e61a5aafa67fe8cca362c))
- **daemon:** recheck an imp’s access on an open ssh connection
  ([#1573](https://github.com/zgeoff/impz/issues/1573))
  ([a539602](https://github.com/zgeoff/impz/commit/a539602d5792726a682153619e976f0885c8691b))
- **daemon:** time out a silent certificate authority
  ([#1569](https://github.com/zgeoff/impz/issues/1569))
  ([2ebc58b](https://github.com/zgeoff/impz/commit/2ebc58b6dec022f3420b345c0db3af9ceaee4c53))
- **daemon:** trim the console log of a running imp
  ([#1574](https://github.com/zgeoff/impz/issues/1574))
  ([98fa5cc](https://github.com/zgeoff/impz/commit/98fa5cc2c1c1fc54a64d99381e7a867743f238b7))
- **daemon:** wait for a checked secret refresh before impd stops
  ([#1570](https://github.com/zgeoff/impz/issues/1570))
  ([95e4fbd](https://github.com/zgeoff/impz/commit/95e4fbdc9b2a69286542546d6370e9501b7c78fe))
- **images:** retry the downloads of the image builds
  ([9d71546](https://github.com/zgeoff/impz/commit/9d7154693f8d6e45166bc69b78b224fd8e565b35))

## [9.0.0-rc.10](https://github.com/zgeoff/impz/compare/v9.0.0-rc.9...v9.0.0-rc.10) (2026-12-24)

### Bug Fixes

- **agent:** send all output of a finished exec to a slow host
  ([#1561](https://github.com/zgeoff/impz/issues/1561))
  ([81817ef](https://github.com/zgeoff/impz/commit/81817ef0a97940d984866ac6d12f982df07c61e8))
- **daemon:** boot a restored imp before removing unused artifacts
  ([#1567](https://github.com/zgeoff/impz/issues/1567))
  ([67b9237](https://github.com/zgeoff/impz/commit/67b92372eff5396b5fe44ec4479fa5c8bbc8bd5d))
- **daemon:** close removed names and ipv6 flows on tightening
  ([#1564](https://github.com/zgeoff/impz/issues/1564))
  ([983c1d1](https://github.com/zgeoff/impz/commit/983c1d15aba04297e7045044840b80641bdc3c06))
- **daemon:** stop zfs clean-up from slowing restores
  ([#1568](https://github.com/zgeoff/impz/issues/1568))
  ([85cbb15](https://github.com/zgeoff/impz/commit/85cbb15a4c897f7b545305e810649376bfa234d2))

## [9.0.0-rc.9](https://github.com/zgeoff/impz/compare/v9.0.0-rc.8...v9.0.0-rc.9) (2026-12-24)

### ⚠ BREAKING CHANGES

- **api:** name each procedure by the word its command has
  ([#1546](https://github.com/zgeoff/impz/issues/1546))
- **cli:** name commands by their procedure and print json
  ([#1541](https://github.com/zgeoff/impz/issues/1541))
- **api:** return the operation of a create at once
  ([#1534](https://github.com/zgeoff/impz/issues/1534))

### Features

- **api:** name each procedure by the word its command has
  ([#1546](https://github.com/zgeoff/impz/issues/1546))
  ([14b4966](https://github.com/zgeoff/impz/commit/14b4966a02a14b1778f574200b368a4eca5103bc))
- **api:** return the operation of a create at once
  ([#1534](https://github.com/zgeoff/impz/issues/1534))
  ([d625ac2](https://github.com/zgeoff/impz/commit/d625ac2e2845da902e0f1b889010c7e67b685ce7))
- **cli:** name commands by their procedure and print json
  ([#1541](https://github.com/zgeoff/impz/issues/1541))
  ([3830f4b](https://github.com/zgeoff/impz/commit/3830f4b07a68155cbbee9e12ec89c7cd085565be))

## [9.0.0-rc.8](https://github.com/zgeoff/impz/compare/v9.0.0-rc.7...v9.0.0-rc.8) (2026-12-23)

### Features

- **testing:** dial servers and forward sockets in tests
  ([#1542](https://github.com/zgeoff/impz/issues/1542))
  ([c4f2798](https://github.com/zgeoff/impz/commit/c4f279831b1ad3f59d73ce33186c1c4287f60aef))

### Bug Fixes

- **daemon:** boot cold after a restore from an older database
  ([#1553](https://github.com/zgeoff/impz/issues/1553))
  ([a72fefd](https://github.com/zgeoff/impz/commit/a72fefd96789b2414e1a03411879c77146d17c13))
- **daemon:** pull the seed image and frontend from mirror.gcr.io
  ([bf1ee70](https://github.com/zgeoff/impz/commit/bf1ee70aa17519fa24333bcb6b2dc32d70b32753))
- **e2e-harness:** stop the connect probe reading as arithmetic
  ([7101c34](https://github.com/zgeoff/impz/commit/7101c34dcfc19855474bbf6ae22edd11a3013ee1))
- **install:** match the cli to the host release
  ([#1551](https://github.com/zgeoff/impz/issues/1551))
  ([848d055](https://github.com/zgeoff/impz/commit/848d0553e64865c1a6447e73bfc47ad059ba13a1))

## [9.0.0-rc.7](https://github.com/zgeoff/impz/compare/v9.0.0-rc.6...v9.0.0-rc.7) (2026-12-23)

### Features

- **testing:** run terminal sessions on the stand-in guest
  ([#1540](https://github.com/zgeoff/impz/issues/1540))
  ([37a1052](https://github.com/zgeoff/impz/commit/37a1052bfc698319a1810b61ddc1684ad8993164))

### Bug Fixes

- **daemon:** let a cut-off full restore finish when run again
  ([#1544](https://github.com/zgeoff/impz/issues/1544))
  ([a95b801](https://github.com/zgeoff/impz/commit/a95b8019d0b1332aee5fe9681240c61c7c3c666b))
- **daemon:** lift the memory limit while a snapshot is written
  ([#1547](https://github.com/zgeoff/impz/issues/1547))
  ([b53dde7](https://github.com/zgeoff/impz/commit/b53dde7cf91f003d92f2f6349402243891deb725))

## [9.0.0-rc.6](https://github.com/zgeoff/impz/compare/v9.0.0-rc.5...v9.0.0-rc.6) (2026-12-23)

### Features

- **daemon:** give each service with a port its own address. Copy the database before you upgrade,
  because 9.0.0-rc.5 and older refuse to open it afterwards
  ([#1524](https://github.com/zgeoff/impz/issues/1524))
  ([b0dc189](https://github.com/zgeoff/impz/commit/b0dc18972118c03527a3351caed338d6673fd16d))
- **testing:** run commands and add images in the test impd
  ([#1520](https://github.com/zgeoff/impz/issues/1520))
  ([055620b](https://github.com/zgeoff/impz/commit/055620bfbf58d1b23f6bcbc23afa2273fde96c32))

### Bug Fixes

- **broker:** close the socket of a refused guest
  ([#1533](https://github.com/zgeoff/impz/issues/1533))
  ([32dfe5a](https://github.com/zgeoff/impz/commit/32dfe5ae9ffa1b4abe654387f5150685d497a0ef))
- **broker:** keep impd up when a guest leaves mid-connect
  ([#1529](https://github.com/zgeoff/impz/issues/1529))
  ([96c13fa](https://github.com/zgeoff/impz/commit/96c13fa5039644872b156efc1ce22a0a8699282c))
- **deps:** remove a duplicate lock file entry ([#1530](https://github.com/zgeoff/impz/issues/1530))
  ([a9a2fec](https://github.com/zgeoff/impz/commit/a9a2fecb8e945f94e48b8a784a804971ebda0db8))
- **deps:** update @zgeoff/mcp-auth to v0.5.7 ([#1522](https://github.com/zgeoff/impz/issues/1522))
  ([49eb4f5](https://github.com/zgeoff/impz/commit/49eb4f531844bf106aa9cbcba9fba3db434b4eb5))
- **release:** retry a failed image push ([#1515](https://github.com/zgeoff/impz/issues/1515))
  ([1c8d8ae](https://github.com/zgeoff/impz/commit/1c8d8ae709ba7231f0093418d9d3bc6582214452))

## [9.0.0-rc.5](https://github.com/zgeoff/impz/compare/v9.0.0-rc.4...v9.0.0-rc.5) (2026-12-22)

### Features

- **daemon:** charge an elastic pool imp for the memory it has
  ([#1512](https://github.com/zgeoff/impz/issues/1512))
  ([9f52d45](https://github.com/zgeoff/impz/commit/9f52d4505619e52136e1929c1e330b2b4326a515))
- **daemon:** run elastic imps on the pool behind a setting
  ([#1510](https://github.com/zgeoff/impz/issues/1510))
  ([03072a6](https://github.com/zgeoff/impz/commit/03072a6a92ac2acbea8658aa0be2b1171e31a94e))

### Bug Fixes

- **daemon:** keep a lost write from ending impd
  ([#1509](https://github.com/zgeoff/impz/issues/1509))
  ([d845f1b](https://github.com/zgeoff/impz/commit/d845f1bffc7c39dfc2866d9fa9bd24c927ced996))
- **pulumi:** accept an old installation id in a refresh's inputs
  ([#1491](https://github.com/zgeoff/impz/issues/1491))
  ([70ba7c9](https://github.com/zgeoff/impz/commit/70ba7c94019b43b92c643313e5f7364bd5a2b68a))

### Performance Improvements

- cut real waits and repeated boot work from unit tests
  ([#1497](https://github.com/zgeoff/impz/issues/1497))
  ([8ee99f8](https://github.com/zgeoff/impz/commit/8ee99f8ccf60bccc00fdf3b26e2899a8d9b3bd8f))

## [9.0.0-rc.4](https://github.com/zgeoff/impz/compare/v9.0.0-rc.3...v9.0.0-rc.4) (2026-12-19)

### Bug Fixes

- **daemon:** stop the waits of move operations when impd stops
  ([cc296c9](https://github.com/zgeoff/impz/commit/cc296c96fc3f1d909761f5a2417f048864aae6f1))
- **durable:** stop in-flight operations when impd stops
  ([194f408](https://github.com/zgeoff/impz/commit/194f408be8655be30c42dc1ce161dfec12d034f5))

## [9.0.0-rc.3](https://github.com/zgeoff/impz/compare/v9.0.0-rc.2...v9.0.0-rc.3) (2026-12-19)

### Bug Fixes

- **pulumi:** accept an old installation id in secret state
  ([#1485](https://github.com/zgeoff/impz/issues/1485))
  ([e4177ba](https://github.com/zgeoff/impz/commit/e4177ba539dfc432811177cf928fe067cb0bbbb1))

## [9.0.0-rc.2](https://github.com/zgeoff/impz/compare/v9.0.0-rc.1...v9.0.0-rc.2) (2026-12-19)

### ⚠ BREAKING CHANGES

- **broker:** a github-app secret takes no installationId, in the API, impz secret
  (--installation-id is gone) and the Pulumi provider. A github-app grant's scope needs an owner,
  and impz grant --repos takes owner/name or owner:all. Existing github-app grants lose their scope
  at the upgrade, and their imps reach no repo until they are granted again.

### Features

- **broker:** name the owner in github-app grants
  ([#1484](https://github.com/zgeoff/impz/issues/1484))
  ([a258a76](https://github.com/zgeoff/impz/commit/a258a76d0c861a2da78470de028bc8eba86ef5b8))

### Bug Fixes

- **daemon:** free a move's room early when the receiver holds no copy
  ([#1475](https://github.com/zgeoff/impz/issues/1475))
  ([f8d0957](https://github.com/zgeoff/impz/commit/f8d09579bd6d549163b8248cc98ae81aad6583f0))
- **daemon:** give a plain exec 10 s to reach its agent, as a builder
  ([#1474](https://github.com/zgeoff/impz/issues/1474))
  ([dfec0a9](https://github.com/zgeoff/impz/commit/dfec0a99bd69548c744ef91034d305bbfd8aaa06))
- **deps:** update module github.com/moby/sys/user to v0.5.1
  ([#1454](https://github.com/zgeoff/impz/issues/1454))
  ([a616c6d](https://github.com/zgeoff/impz/commit/a616c6dcb0490f764bf4bfe3a9bcde3e9cf28c9d))
- **deps:** update weekly updates ([#1350](https://github.com/zgeoff/impz/issues/1350))
  ([3f08e27](https://github.com/zgeoff/impz/commit/3f08e27e617953f1ffef9e4a93e9e3b567b74627))
- **host:** pin kernel-builder ubuntu digest to match its apt snapshot
  ([#1464](https://github.com/zgeoff/impz/issues/1464))
  ([b524d72](https://github.com/zgeoff/impz/commit/b524d72b003b78668618127bf5aab6f4c4c57aed))
- **moves:** retry a set fetch after the sender drops its connection
  ([#1473](https://github.com/zgeoff/impz/issues/1473))
  ([06a09bb](https://github.com/zgeoff/impz/commit/06a09bb0d82f7f0aff494e00c8996e575cc13b12))
- **process-bun:** end a pipe read a second after its command exits
  ([#1472](https://github.com/zgeoff/impz/issues/1472))
  ([938ae4b](https://github.com/zgeoff/impz/commit/938ae4bdcae6e837265b7d19fefd7a6202e0e3ae))

## [9.0.0-rc.1](https://github.com/zgeoff/impz/compare/v9.0.0-rc...v9.0.0-rc.1) (2026-12-13)

### ⚠ BREAKING CHANGES

- **mcp:** shorten replies and support edits and command continuation
  ([#1422](https://github.com/zgeoff/impz/issues/1422))
- impz move drops --resume, and no longer drives the move stream.

### Features

- **daemon:** carry an imp's grants in a move over a set
  ([#1413](https://github.com/zgeoff/impz/issues/1413))
  ([2de4d63](https://github.com/zgeoff/impz/commit/2de4d63189a144f1f57e98787543ec096d370349))
- **mcp:** shorten replies and support edits and command continuation
  ([#1422](https://github.com/zgeoff/impz/issues/1422))
  ([a0b4709](https://github.com/zgeoff/impz/commit/a0b47098e6b1ef9faf2767d65439a42c16fdf1fc))
- move every imp over a set, and remove the move stream
  ([#1417](https://github.com/zgeoff/impz/issues/1417))
  ([ae37103](https://github.com/zgeoff/impz/commit/ae37103e0d8989f89fd165dd151ac233e81a9119))

### Bug Fixes

- **agent:** take the copytruncate count with the log follow's open
  ([#1415](https://github.com/zgeoff/impz/issues/1415))
  ([df93bf8](https://github.com/zgeoff/impz/commit/df93bf8ef83297fcdd567601729db0dd1a7de14e))
- **daemon:** write a move's checkpoint history before the imp stops
  ([#1419](https://github.com/zgeoff/impz/issues/1419))
  ([3c80f6b](https://github.com/zgeoff/impz/commit/3c80f6ba066ed6130035706b5d1adbcd9b2e72b2))

## [9.0.0-rc](https://github.com/zgeoff/impz/compare/v8.25.0...v9.0.0-rc) (2026-12-11)

### ⚠ BREAKING CHANGES

- **daemon:** grants.add requires scope for a github-app secret, and grants.details gains scope.
- **daemon:** mint github-app tokens on demand per imp
  ([#1398](https://github.com/zgeoff/impz/issues/1398))
- **api:** impd answers BAD_REQUEST, naming the field, to a call that sends a field its procedure
  does not define. A client that sends extra fields must send only the defined fields.
- **daemon:** receive a move over a set, sent with one public call
  ([#1393](https://github.com/zgeoff/impz/issues/1393))
- move impz to orpc 2.0 ([#1367](https://github.com/zgeoff/impz/issues/1367))
- **api,daemon,cli,dashboard:** hold grants on tokens
  ([#1361](https://github.com/zgeoff/impz/issues/1361))
- **api,daemon:** accept an imp reference on every way in
  ([#1352](https://github.com/zgeoff/impz/issues/1352))
- **daemon:** resolve imp references in the imps routes
  ([#1349](https://github.com/zgeoff/impz/issues/1349))
- **daemon:** check handler lists, leases and pins with decide
  ([#1341](https://github.com/zgeoff/impz/issues/1341))
- **daemon:** check every api call with decide in the middleware
  ([#1338](https://github.com/zgeoff/impz/issues/1338))

### Features

- **agent:** reidentify a restored guest ([#1373](https://github.com/zgeoff/impz/issues/1373))
  ([8431937](https://github.com/zgeoff/impz/commit/8431937f55740b19372558140df0f7198b3fa258))
- **api,daemon,cli,dashboard:** hold grants on tokens
  ([#1361](https://github.com/zgeoff/impz/issues/1361))
  ([e19b6ee](https://github.com/zgeoff/impz/commit/e19b6ee3a68c6df33f7968f1451ee3c88b627b9f))
- **api,daemon:** accept an imp reference on every way in
  ([#1352](https://github.com/zgeoff/impz/issues/1352))
  ([7567529](https://github.com/zgeoff/impz/commit/75675295c3d0665d0c37d13bbad402dd99798401))
- **api,daemon:** add a github-app secret kind ([#1372](https://github.com/zgeoff/impz/issues/1372))
  ([5a70e5c](https://github.com/zgeoff/impz/commit/5a70e5c7da737b11af25a3d460931479d1ee2563))
- **api:** refuse unknown fields in every procedure input
  ([#1396](https://github.com/zgeoff/impz/issues/1396))
  ([0ad4644](https://github.com/zgeoff/impz/commit/0ad4644a7acbf55d358daf8c7cd681ff8744f142))
- **cli,mcp:** fork a running imp's memory, on by default
  ([#1380](https://github.com/zgeoff/impz/issues/1380))
  ([a0d1b32](https://github.com/zgeoff/impz/commit/a0d1b329a1462478ef2de2a2f322d9965e8192e2))
- **daemon,cli,mcp:** take a project and labels on create, fork, update
  ([#1366](https://github.com/zgeoff/impz/issues/1366))
  ([419c5db](https://github.com/zgeoff/impz/commit/419c5dbd699a44dafc801f051d018b2e977b19d1))
- **daemon,cli:** sign every move call between hosts
  ([#1368](https://github.com/zgeoff/impz/issues/1368))
  ([83b58db](https://github.com/zgeoff/impz/commit/83b58db1a639a09fa5e79044c164b380daf77771))
- **daemon,cli:** trust other hosts' keys ([#1365](https://github.com/zgeoff/impz/issues/1365))
  ([565f18d](https://github.com/zgeoff/impz/commit/565f18db3988eb022b10eff43ea6c34f4999ccea))
- **daemon:** add the sender's ticket record for moves
  ([#1388](https://github.com/zgeoff/impz/issues/1388))
  ([d897acf](https://github.com/zgeoff/impz/commit/d897acfe6a83839a03828c56b0350d5c4ca37328))
- **daemon:** carry a set move's disk as a zfs-stream between zfs hosts
  ([#1407](https://github.com/zgeoff/impz/issues/1407))
  ([724ae2b](https://github.com/zgeoff/impz/commit/724ae2b9f0229287655061b9bf5177fdb7f7cf0f))
- **daemon:** carry an imp's checkpoints in a set move, as deltas
  ([#1409](https://github.com/zgeoff/impz/issues/1409))
  ([56c1d1d](https://github.com/zgeoff/impz/commit/56c1d1d0860f7d4324caa58fa73d65159369b758))
- **daemon:** carry sleeps and moved disks in artifact sets
  ([#1385](https://github.com/zgeoff/impz/issues/1385))
  ([abc7971](https://github.com/zgeoff/impz/commit/abc7971d0bdd3e5bcc81829386fbdb9fa8ea859b))
- **daemon:** check every api call with decide in the middleware
  ([#1338](https://github.com/zgeoff/impz/issues/1338))
  ([e4386ef](https://github.com/zgeoff/impz/commit/e4386ef8ce990b911d5dcabf881f44db0ca115d6))
- **daemon:** check handler lists, leases and pins with decide
  ([#1341](https://github.com/zgeoff/impz/issues/1341))
  ([32d7562](https://github.com/zgeoff/impz/commit/32d756259cc5a589d27ef66d3eb037879411c52c))
- **daemon:** fetch a sent set from its peer through the peer repository
  ([#1387](https://github.com/zgeoff/impz/issues/1387))
  ([0481e62](https://github.com/zgeoff/impz/commit/0481e621f703ecd8bb43a7a81c3b42ca03f00360))
- **daemon:** fork a running imp's memory behind a setting
  ([#1375](https://github.com/zgeoff/impz/issues/1375))
  ([0401dc9](https://github.com/zgeoff/impz/commit/0401dc9ae3a442b32ca42fae1cb2b926f0f9ffa3))
- **daemon:** make every way in produce a principal
  ([#1344](https://github.com/zgeoff/impz/issues/1344))
  ([206e63f](https://github.com/zgeoff/impz/commit/206e63fb36df29ef82831a204b57fee5f5fcc6ce))
- **daemon:** mint github-app tokens on demand per imp
  ([#1398](https://github.com/zgeoff/impz/issues/1398))
  ([e419baf](https://github.com/zgeoff/impz/commit/e419bafd98acee1beb9b200f190c91ebc8afd105))
- **daemon:** move a sleeping imp over a set and wake it from memory
  ([#1397](https://github.com/zgeoff/impz/issues/1397))
  ([7d75288](https://github.com/zgeoff/impz/commit/7d75288e69c8d414b05f31d6c1af84510dc59feb))
- **daemon:** open and start a move over a set ([#1390](https://github.com/zgeoff/impz/issues/1390))
  ([b594e4e](https://github.com/zgeoff/impz/commit/b594e4eb659307e2feedb149eeeaeb8dd80653ea))
- **daemon:** put exec, tunnels, ssh, mcp and cli placement on grants
  ([#1342](https://github.com/zgeoff/impz/issues/1342))
  ([cd4273d](https://github.com/zgeoff/impz/commit/cd4273d27f12abbcd3904beab04e3d31febb6074))
- **daemon:** re-read the caller's credential where each write happens
  ([#1363](https://github.com/zgeoff/impz/issues/1363))
  ([2fc2ac5](https://github.com/zgeoff/impz/commit/2fc2ac547929b0c4ab534116aaf453528492cb91))
- **daemon:** read the principal everywhere and delete the caller
  ([#1346](https://github.com/zgeoff/impz/issues/1346))
  ([9d2b322](https://github.com/zgeoff/impz/commit/9d2b322870a3513912f61423a0e2ae46f3bfeb32))
- **daemon:** receive a move over a set, sent with one public call
  ([#1393](https://github.com/zgeoff/impz/issues/1393))
  ([9856685](https://github.com/zgeoff/impz/commit/98566851874f6aa4ac2170e9fd7fa0da2af38497))
- **daemon:** resolve imp references in the imps routes
  ([#1349](https://github.com/zgeoff/impz/issues/1349))
  ([cc7bc3a](https://github.com/zgeoff/impz/commit/cc7bc3accf0cfff439d96cea8ad88cd9b620d472))
- **daemon:** restore boot templates as a durable operation
  ([#1379](https://github.com/zgeoff/impz/issues/1379))
  ([edaccb1](https://github.com/zgeoff/impz/commit/edaccb1829510a8e9fed405f47616911baa68e06))
- **daemon:** scope a github-app grant to a list of repos
  ([#1401](https://github.com/zgeoff/impz/issues/1401))
  ([5425393](https://github.com/zgeoff/impz/commit/54253938b858b541893df78f88e50833fc5162f0))
- **daemon:** serve an imp in a project at its own host label
  ([#1353](https://github.com/zgeoff/impz/issues/1353))
  ([4a04473](https://github.com/zgeoff/impz/commit/4a04473aebcc5dca2a9f506f82424d2b90d7c6b4))
- **daemon:** take the slot lease in the vm runtime's boot and wake
  ([#1369](https://github.com/zgeoff/impz/issues/1369))
  ([d610fe5](https://github.com/zgeoff/impz/commit/d610fe5f53ad90e3950bcc196b1edee1f4f768ca))
- **daemon:** wake a guest into a new identity through a claim wake
  ([#1374](https://github.com/zgeoff/impz/issues/1374))
  ([bb1366f](https://github.com/zgeoff/impz/commit/bb1366f33b6e535692eb15a8ca7de959bfd15ae0))
- move impz to orpc 2.0 ([#1367](https://github.com/zgeoff/impz/issues/1367))
  ([7d98844](https://github.com/zgeoff/impz/commit/7d988448afb3992e83eb780b2852ee2e9f0faea8))
- **release:** cut release candidates of the pending major
  ([#1410](https://github.com/zgeoff/impz/issues/1410))
  ([589e121](https://github.com/zgeoff/impz/commit/589e121629c76b1e6e4af1fbe999fd44e4577c63))
- **verify:** describe each feature as a map, on the new wringer
  ([#1395](https://github.com/zgeoff/impz/issues/1395))
  ([1c3bf54](https://github.com/zgeoff/impz/commit/1c3bf5453d7b16665cddb87298f8f1239ffcf046))

### Bug Fixes

- **ci:** ignore every trailing comma in the breaking-change compare
  ([#1382](https://github.com/zgeoff/impz/issues/1382))
  ([61a735f](https://github.com/zgeoff/impz/commit/61a735fc1fd27b8d2dfecd8e21ae46669f960bf2))
- **daemon:** give a builder exec 10 s to connect, name the failed stage
  ([#1389](https://github.com/zgeoff/impz/issues/1389))
  ([5f461e1](https://github.com/zgeoff/impz/commit/5f461e187bdefd582fcacddb74ea01c37607fa69))
- **daemon:** serve a tailnet service from a socket named for its imp
  ([#1359](https://github.com/zgeoff/impz/issues/1359))
  ([52491c5](https://github.com/zgeoff/impz/commit/52491c5947e0b3d86c9ef0b12a7e665379650ee6))
- **deps:** update go to 1.27.5 and pkg/sftp to 1.13.13
  ([#1408](https://github.com/zgeoff/impz/issues/1408))
  ([3b74ffb](https://github.com/zgeoff/impz/commit/3b74ffb282a2e916d31df9f2c76dcf285bb196b9))

## [8.25.0](https://github.com/zgeoff/impz/compare/v8.24.0...v8.25.0) (2026-12-05)

### Features

- **daemon:** grow an imp that swaps in and hold its shrinks
  ([#1332](https://github.com/zgeoff/impz/issues/1332))
  ([fe5cf76](https://github.com/zgeoff/impz/commit/fe5cf76ebcf567bb6f96b33f0c8961a57e62d53c))

### Bug Fixes

- **review:** drop the duplicate project-testing rule
  ([#1334](https://github.com/zgeoff/impz/issues/1334))
  ([60cc4dc](https://github.com/zgeoff/impz/commit/60cc4dc2e579ef69ee579f36db9582524e18fccf))

## [8.24.0](https://github.com/zgeoff/impz/compare/v8.23.0...v8.24.0) (2026-12-05)

### Features

- **daemon:** store owner, project and labels on each imp
  ([#1330](https://github.com/zgeoff/impz/issues/1330))
  ([4f08f30](https://github.com/zgeoff/impz/commit/4f08f3044865c3034a9116d927c74ea9d6ec0e34))

## [8.23.0](https://github.com/zgeoff/impz/compare/v8.22.0...v8.23.0) (2026-12-05)

### Features

- **daemon:** add a pure decide, grant schemas and a grant matcher
  ([#1326](https://github.com/zgeoff/impz/issues/1326))
  ([cc27167](https://github.com/zgeoff/impz/commit/cc2716718c36e845d524b8cd9a32aae461aa9782))

## [8.22.0](https://github.com/zgeoff/impz/compare/v8.21.0...v8.22.0) (2026-12-05)

### Features

- **daemon:** key broker and resolver state by lease
  ([#1323](https://github.com/zgeoff/impz/issues/1323))
  ([24b1d60](https://github.com/zgeoff/impz/commit/24b1d609951aedc2a86b0ae1b041688ee4ab106b))

## [8.21.0](https://github.com/zgeoff/impz/compare/v8.20.1...v8.21.0) (2026-12-05)

### Features

- **daemon:** keep sleep memory as sleep artifacts
  ([#1304](https://github.com/zgeoff/impz/issues/1304))
  ([8acb400](https://github.com/zgeoff/impz/commit/8acb400f35299a849a5a195b1934f9f26e0ae2c5))
- **daemon:** report artifacts whose disk file is missing in system info
  ([#1311](https://github.com/zgeoff/impz/issues/1311))
  ([7c9fe0a](https://github.com/zgeoff/impz/commit/7c9fe0a703576aad8093cf3ee5d682b0742f7365))
- **daemon:** store boot templates as artifacts that restores hold
  ([#1305](https://github.com/zgeoff/impz/issues/1305))
  ([1154c2e](https://github.com/zgeoff/impz/commit/1154c2eb2b2aade711b3c256458a73adcd0d3634))

## [8.20.1](https://github.com/zgeoff/impz/compare/v8.20.0...v8.20.1) (2026-12-04)

### Bug Fixes

- **deps:** update cross-spawn to clear the audit
  ([#1308](https://github.com/zgeoff/impz/issues/1308))
  ([ac8efe4](https://github.com/zgeoff/impz/commit/ac8efe4e1f1470c64d29fbe5c7e87510a98711de))

## [8.20.0](https://github.com/zgeoff/impz/compare/v8.19.0...v8.20.0) (2026-12-04)

### Features

- **daemon:** run guests in network namespaces by default
  ([#1301](https://github.com/zgeoff/impz/issues/1301))
  ([a96e8bb](https://github.com/zgeoff/impz/commit/a96e8bbf2742efb4f7f7007569554c0dde24bcac))

### Bug Fixes

- **ci:** fall back to a second kernel.org host for e2fsprogs
  ([#1307](https://github.com/zgeoff/impz/issues/1307))
  ([e51f456](https://github.com/zgeoff/impz/commit/e51f4565316fd38555af46e3ecb9f6770f4fabc0))
- **deps:** update cross-spawn to fix advisories
  ([#1232](https://github.com/zgeoff/impz/issues/1232))
  ([f29258c](https://github.com/zgeoff/impz/commit/f29258c8df147e6384507931315ed66cd7c2a32e))

## [8.19.0](https://github.com/zgeoff/impz/compare/v8.18.0...v8.19.0) (2026-12-03)

### Features

- **daemon:** sweep artifact staging, budget checkpoints and pin them
  ([#1298](https://github.com/zgeoff/impz/issues/1298))
  ([95e3523](https://github.com/zgeoff/impz/commit/95e3523123294403d55dbd57b297203eb302b7d8))

## [8.18.0](https://github.com/zgeoff/impz/compare/v8.17.0...v8.18.0) (2026-12-03)

### Features

- **daemon:** move images, templates and checkpoints onto artifacts
  ([#1293](https://github.com/zgeoff/impz/issues/1293))
  ([1e81f17](https://github.com/zgeoff/impz/commit/1e81f177848c358a75a7cb1d3c967cb7baeb9b71))
- **daemon:** publish and fetch artifact sets behind a setting
  ([#1297](https://github.com/zgeoff/impz/issues/1297))
  ([ef20d7b](https://github.com/zgeoff/impz/commit/ef20d7b4b5ebd274a187f5eca12d78bce55c6b86))

## [8.17.0](https://github.com/zgeoff/impz/compare/v8.16.1...v8.17.0) (2026-12-03)

### Features

- **daemon:** write image root filesystems with mke2fs -d from a tar
  ([#1285](https://github.com/zgeoff/impz/issues/1285))
  ([2be60d0](https://github.com/zgeoff/impz/commit/2be60d0884599ebaf6c647ab3a9b46743f6b9660))

### Bug Fixes

- **deploy:** accept public ports in the bootstrap health check
  ([#1291](https://github.com/zgeoff/impz/issues/1291))
  ([766351f](https://github.com/zgeoff/impz/commit/766351f07f1b40160dbb36ce0f04e58a9e12f6c2))

## [8.16.1](https://github.com/zgeoff/impz/compare/v8.16.0...v8.16.1) (2026-12-03)

### Bug Fixes

- **pulumi:** ship the sdk as javascript with declaration files
  ([#1283](https://github.com/zgeoff/impz/issues/1283))
  ([98ee2aa](https://github.com/zgeoff/impz/commit/98ee2aa0fc4a935f79f943c87ceed116cdd2a973))

## [8.16.0](https://github.com/zgeoff/impz/compare/v8.15.0...v8.16.0) (2026-12-03)

### Features

- **daemon:** seal artifacts in the background and wait for seals
  ([#1278](https://github.com/zgeoff/impz/issues/1278))
  ([f35dc73](https://github.com/zgeoff/impz/commit/f35dc73348c784ef71ad0829b630e5bef2784957))

## [8.15.0](https://github.com/zgeoff/impz/compare/v8.14.0...v8.15.0) (2026-12-03)

### Features

- **daemon:** add artifact tables, service, create operation, retention
  ([#1275](https://github.com/zgeoff/impz/issues/1275))
  ([3dfaf84](https://github.com/zgeoff/impz/commit/3dfaf84a054878b1b0f65fae0ef4345521eb7628))

## [8.14.0](https://github.com/zgeoff/impz/compare/v8.13.0...v8.14.0) (2026-12-03)

### Features

- **release:** publish the pulumi plugin and @impz/pulumi
  ([#1274](https://github.com/zgeoff/impz/issues/1274))
  ([d95914c](https://github.com/zgeoff/impz/commit/d95914cde7752ba6739f63b1da3b0a6394f3d041))

## [8.13.0](https://github.com/zgeoff/impz/compare/v8.12.0...v8.13.0) (2026-12-03)

### Features

- **pulumi:** manage networks, images, aliases and templates from pulumi
  ([#1271](https://github.com/zgeoff/impz/issues/1271))
  ([07c7672](https://github.com/zgeoff/impz/commit/07c76720d860a8324a6af2a6acc243d56bfb10ea))

## [8.12.0](https://github.com/zgeoff/impz/compare/v8.11.0...v8.12.0) (2026-12-03)

### Features

- **daemon:** give every cold boot one inside link with namespaces on
  ([#1270](https://github.com/zgeoff/impz/issues/1270))
  ([d234f7e](https://github.com/zgeoff/impz/commit/d234f7ec6c51bde54e18fc25fe450126e999245e))

## [8.11.0](https://github.com/zgeoff/impz/compare/v8.10.0...v8.11.0) (2026-12-03)

### Features

- **pulumi:** manage impd's tokens, secrets and grants from pulumi
  ([#1266](https://github.com/zgeoff/impz/issues/1266))
  ([e1b3e47](https://github.com/zgeoff/impz/commit/e1b3e471cec19bb32f6dadd04a4ceb75459777f7))

## [8.10.0](https://github.com/zgeoff/impz/compare/v8.9.0...v8.10.0) (2026-12-03)

### Features

- **daemon:** give each imp's tap a network namespace of its own
  ([#1263](https://github.com/zgeoff/impz/issues/1263))
  ([10e4eb7](https://github.com/zgeoff/impz/commit/10e4eb700bf9bd631a5509c8db37ca0a63de3d21))

## [8.9.0](https://github.com/zgeoff/impz/compare/v8.8.0...v8.9.0) (2026-12-03)

### Features

- **daemon:** check secret generations on grant, token and alias writes
  ([#1261](https://github.com/zgeoff/impz/issues/1261))
  ([e9d0aa5](https://github.com/zgeoff/impz/commit/e9d0aa53c15868b6424724b1097ab474ceef2af0))

## [8.8.0](https://github.com/zgeoff/impz/compare/v8.7.0...v8.8.0) (2026-12-03)

### Features

- **daemon:** hold each imp's slot in a lease that drains on release
  ([#1253](https://github.com/zgeoff/impz/issues/1253))
  ([a38a5d8](https://github.com/zgeoff/impz/commit/a38a5d87d6ed34ffdad355904770f34291ec2074))

## [8.7.0](https://github.com/zgeoff/impz/compare/v8.6.0...v8.7.0) (2026-12-02)

### Features

- **cli:** explain an imp's last boot with impz explain
  ([#1251](https://github.com/zgeoff/impz/issues/1251))
  ([adafbc4](https://github.com/zgeoff/impz/commit/adafbc4732d98d6dd00db75b38dce13fa3916b04))

## [8.6.0](https://github.com/zgeoff/impz/compare/v8.5.0...v8.6.0) (2026-12-02)

### Features

- **daemon:** run a vm sleep as a durable operation
  ([#1248](https://github.com/zgeoff/impz/issues/1248))
  ([121d4ab](https://github.com/zgeoff/impz/commit/121d4ab231d33f118298262c06e99022173be3b2))

### Performance Improvements

- **durable:** end a step and start the next in one commit
  ([#1250](https://github.com/zgeoff/impz/issues/1250))
  ([3775c05](https://github.com/zgeoff/impz/commit/3775c0585ebd070eebf89a191f9ce7cc65fabe64))

## [8.5.0](https://github.com/zgeoff/impz/compare/v8.4.0...v8.5.0) (2026-12-02)

### Features

- **daemon:** run a vm wake as a durable operation
  ([#1246](https://github.com/zgeoff/impz/issues/1246))
  ([129923b](https://github.com/zgeoff/impz/commit/129923bb8475e87da4761322225ca9af98fd3f2e))

## [8.4.0](https://github.com/zgeoff/impz/compare/v8.3.0...v8.4.0) (2026-12-02)

### Features

- **daemon:** run a vm boot as a durable operation
  ([#1243](https://github.com/zgeoff/impz/issues/1243))
  ([6bff08f](https://github.com/zgeoff/impz/commit/6bff08fca5d60f096033190b5a54d9ad2b2161f4))

## [8.3.0](https://github.com/zgeoff/impz/compare/v8.2.0...v8.3.0) (2026-12-02)

### Features

- **durable:** write at a step's start and read open operations
  ([#1241](https://github.com/zgeoff/impz/issues/1241))
  ([0301f9e](https://github.com/zgeoff/impz/commit/0301f9e2aa8c011df0f1914ba79f2b0cf2bf2d99))

## [8.2.0](https://github.com/zgeoff/impz/compare/v8.1.0...v8.2.0) (2026-12-02)

### Features

- **daemon:** code each wake fallback by why its memory was unusable
  ([#1236](https://github.com/zgeoff/impz/issues/1236))
  ([b772244](https://github.com/zgeoff/impz/commit/b7722441ca845f694473441a8b6dac3aec33b1bf))

## [8.1.0](https://github.com/zgeoff/impz/compare/v8.0.0...v8.1.0) (2026-12-02)

### Features

- **durable:** resolve an unknown step after a restart
  ([#1233](https://github.com/zgeoff/impz/issues/1233))
  ([84324f6](https://github.com/zgeoff/impz/commit/84324f613ce9c15df1b6d92395abe5bba18fc3b0))

## [8.0.0](https://github.com/zgeoff/impz/compare/v7.16.1...v8.0.0) (2026-12-01)

### ⚠ BREAKING CHANGES

- **client:** @impz/client renames ImpClient.buildImage to createImage and the exported type
  BuildImageOptions to CreateImageOptions, with no aliases.

### Code Refactoring

- **client:** rename the image build method, bump oxlint-config
  ([#1226](https://github.com/zgeoff/impz/issues/1226))
  ([1d65663](https://github.com/zgeoff/impz/commit/1d65663306d0809c401e5e05edbe65a8046c4df0))

## [7.16.1](https://github.com/zgeoff/impz/compare/v7.16.0...v7.16.1) (2026-12-01)

### Bug Fixes

- **daemon:** pin the build image to the multi-arch imp-base index
  ([#1221](https://github.com/zgeoff/impz/issues/1221))
  ([275c40d](https://github.com/zgeoff/impz/commit/275c40d1fc47bc4bc917c3466d1476326e2d053c))

## [7.16.0](https://github.com/zgeoff/impz/compare/v7.15.0...v7.16.0) (2026-12-01)

### Features

- **imp-vz:** add the vz save and restore spike and its results
  ([#1207](https://github.com/zgeoff/impz/issues/1207))
  ([75f4c28](https://github.com/zgeoff/impz/commit/75f4c28a5f6cea2fc67938ebe0be3f02cfb1d7a3))

## [7.15.0](https://github.com/zgeoff/impz/compare/v7.14.2...v7.15.0) (2026-12-01)

### Features

- **images:** add busybox-static to the base image
  ([#1217](https://github.com/zgeoff/impz/issues/1217))
  ([09576d3](https://github.com/zgeoff/impz/commit/09576d311c70c708ad3ab97178223a006e4cb0bb))

## [7.14.2](https://github.com/zgeoff/impz/compare/v7.14.1...v7.14.2) (2026-12-01)

### Bug Fixes

- **cli:** run the identity test's broker on its frozen clock
  ([#1214](https://github.com/zgeoff/impz/issues/1214))
  ([5a3072c](https://github.com/zgeoff/impz/commit/5a3072c3c6a95c3bc7254221d32757ab23822e76))
- **deps:** update cross-spawn, ignore 1 unfixed advisory
  ([#1175](https://github.com/zgeoff/impz/issues/1175))
  ([5554f3e](https://github.com/zgeoff/impz/commit/5554f3ecd256fedacd905bfdd01a8ed3308d754d))

## [7.14.1](https://github.com/zgeoff/impz/compare/v7.14.0...v7.14.1) (2026-12-01)

### Bug Fixes

- **client:** export one archive per build in the alias test
  ([#1211](https://github.com/zgeoff/impz/issues/1211))
  ([6a55213](https://github.com/zgeoff/impz/commit/6a55213bf5995f940c5dcf476ff6e934fac32493))

## [7.14.0](https://github.com/zgeoff/impz/compare/v7.13.1...v7.14.0) (2026-12-01)

### Features

- **daemon:** run arm64 guests and publish arm64 release assets
  ([#1208](https://github.com/zgeoff/impz/issues/1208))
  ([743ac85](https://github.com/zgeoff/impz/commit/743ac858d4e5178325817d337fdfdbdd335d57f5))
- **kernel:** build and smoke-boot an arm64 guest in ci
  ([#1197](https://github.com/zgeoff/impz/issues/1197))
  ([a2502e0](https://github.com/zgeoff/impz/commit/a2502e07de810802174964fc35ada5e76b57e2ee))

## [7.13.1](https://github.com/zgeoff/impz/compare/v7.13.0...v7.13.1) (2026-11-30)

### Bug Fixes

- **release:** pin packed dependencies to the catalog's exact versions
  ([#1182](https://github.com/zgeoff/impz/issues/1182))
  ([93b7bb6](https://github.com/zgeoff/impz/commit/93b7bb6133f1f03afde377d600a338d51017b872))

## [7.13.0](https://github.com/zgeoff/impz/compare/v7.12.0...v7.13.0) (2026-11-30)

### Features

- **host:** open listed host tcp ports to imps only
  ([#1176](https://github.com/zgeoff/impz/issues/1176))
  ([17d09da](https://github.com/zgeoff/impz/commit/17d09da51428976c36d8edfc90856bbf04a5b1b1))

## [7.12.0](https://github.com/zgeoff/impz/compare/v7.11.0...v7.12.0) (2026-11-29)

### Features

- **daemon:** serve the api on its own host under the domain
  ([#1171](https://github.com/zgeoff/impz/issues/1171))
  ([42ee763](https://github.com/zgeoff/impz/commit/42ee7633f3d2d09b44e2c473d20db6b74e92deab))

## [7.11.0](https://github.com/zgeoff/impz/compare/v7.10.0...v7.11.0) (2026-11-28)

### Features

- **vm:** warm recorded blocks in first-fault order up to the cap
  ([#1168](https://github.com/zgeoff/impz/issues/1168))
  ([0e1eb85](https://github.com/zgeoff/impz/commit/0e1eb85e90e9707de76c6932b2469531c749a456))

## [7.10.0](https://github.com/zgeoff/impz/compare/v7.9.0...v7.10.0) (2026-11-28)

### Features

- **daemon:** warm the blocks a wake served, not the whole memory file
  ([#1165](https://github.com/zgeoff/impz/issues/1165))
  ([58b2d57](https://github.com/zgeoff/impz/commit/58b2d574d36580c8363e137f469d189b5f7ed2b4))

## [7.9.0](https://github.com/zgeoff/impz/compare/v7.8.1...v7.9.0) (2026-11-28)

### Features

- **imps:** back elastic imps' cold boots with transparent huge pages
  ([#1164](https://github.com/zgeoff/impz/issues/1164))
  ([92f7e31](https://github.com/zgeoff/impz/commit/92f7e31b4abe66dade95d7fbd8d2632cd0015f0f))

### Performance Improvements

- **vm:** quiet the guest kernel's serial console at boot
  ([#1163](https://github.com/zgeoff/impz/issues/1163))
  ([1164f95](https://github.com/zgeoff/impz/commit/1164f957cae76ff131ccbb472ffe1baece121685))

## [7.8.1](https://github.com/zgeoff/impz/compare/v7.8.0...v7.8.1) (2026-11-28)

### Bug Fixes

- **verify:** flag only the features a change can reach
  ([#1155](https://github.com/zgeoff/impz/issues/1155))
  ([0f7a02f](https://github.com/zgeoff/impz/commit/0f7a02fdfc9a08985f1a528fc388ffd38938d9a4))

## [7.8.0](https://github.com/zgeoff/impz/compare/v7.7.0...v7.8.0) (2026-11-23)

### Features

- add image aliases to impd and the cli ([#1144](https://github.com/zgeoff/impz/issues/1144))
  ([5a54780](https://github.com/zgeoff/impz/commit/5a54780cff8d8092cd5b05eeb51ea577b2045c39))

## [7.7.0](https://github.com/zgeoff/impz/compare/v7.6.1...v7.7.0) (2026-11-21)

### Features

- **verify:** upload evidence from the launch targets
  ([#1119](https://github.com/zgeoff/impz/issues/1119))
  ([609a9ba](https://github.com/zgeoff/impz/commit/609a9ba1b7572a4fa8d85c3844eea8bef201b237))

## [7.6.1](https://github.com/zgeoff/impz/compare/v7.6.0...v7.6.1) (2026-11-20)

### Bug Fixes

- **testing:** hold pongs while the fault proxy is frozen
  ([#1100](https://github.com/zgeoff/impz/issues/1100))
  ([5029265](https://github.com/zgeoff/impz/commit/5029265b76154f92878298acd93005d876097d69))

## [7.6.0](https://github.com/zgeoff/impz/compare/v7.5.1...v7.6.0) (2026-11-20)

### Features

- **testing:** add fault hooks and a test identity issuer
  ([#1096](https://github.com/zgeoff/impz/issues/1096))
  ([6279099](https://github.com/zgeoff/impz/commit/627909950a5bcf9b15af17260f804fdf7e72280d))

## [7.5.1](https://github.com/zgeoff/impz/compare/v7.5.0...v7.5.1) (2026-11-19)

### Bug Fixes

- **deps:** update module github.com/moby/buildkit to v0.35.0
  ([#1070](https://github.com/zgeoff/impz/issues/1070))
  ([17c7d7c](https://github.com/zgeoff/impz/commit/17c7d7c5dbaa50a9cf91c1b43b96f22dc71f1d5f))

## [7.5.0](https://github.com/zgeoff/impz/compare/v7.4.0...v7.5.0) (2026-11-18)

### Features

- **images:** let image builders boot elastic on ordinary pages
  ([#1052](https://github.com/zgeoff/impz/issues/1052))
  ([25de600](https://github.com/zgeoff/impz/commit/25de600449208b3b1f773e2aad99e93f39826083))

## [7.4.0](https://github.com/zgeoff/impz/compare/v7.3.0...v7.4.0) (2026-11-18)

### Features

- **governor:** set the priority ram kept outside the pool
  ([#1049](https://github.com/zgeoff/impz/issues/1049))
  ([e7a1e96](https://github.com/zgeoff/impz/commit/e7a1e9622ee3ed47dee945245b566db99c4a5c8a))

## [7.3.0](https://github.com/zgeoff/impz/compare/v7.2.0...v7.3.0) (2026-11-16)

### Features

- **verify:** add a read-only prod target on the public mcp route
  ([#1032](https://github.com/zgeoff/impz/issues/1032))
  ([6c7abac](https://github.com/zgeoff/impz/commit/6c7abaccd4f4502a4dab292e7bffc6fee0b5c092))

## [7.2.0](https://github.com/zgeoff/impz/compare/v7.1.0...v7.2.0) (2026-11-14)

### Features

- add the impz verify cli and its ci gate ([#1029](https://github.com/zgeoff/impz/issues/1029))
  ([a20bd30](https://github.com/zgeoff/impz/commit/a20bd302748aa59a1b10e451f2f21b62eac05d9e))

## [7.1.0](https://github.com/zgeoff/impz/compare/v7.0.1...v7.1.0) (2026-11-14)

### Features

- **daemon:** serve service clients on the public mcp route
  ([#1026](https://github.com/zgeoff/impz/issues/1026))
  ([6b37833](https://github.com/zgeoff/impz/commit/6b3783334c115aed0f16670ae43b34f39189436a))

## [7.0.1](https://github.com/zgeoff/impz/compare/v7.0.0...v7.0.1) (2026-11-14)

### Bug Fixes

- **deps:** update module golang.org/x/sys to v0.50.0
  ([#1024](https://github.com/zgeoff/impz/issues/1024))
  ([efad637](https://github.com/zgeoff/impz/commit/efad637686637c89635ef234cd09389f54c7182e))

## [7.0.0](https://github.com/zgeoff/impz/compare/v6.12.0...v7.0.0) (2026-11-13)

### ⚠ BREAKING CHANGES

- **auth:** `impz oauth approve` and the `oauth.approvals` calls are gone;
  `impz oauth passkey enroll|ls|rm|reset` and `oauth.passkeys` take their place. An OAuth grant
  lists `approvedBy` in place of `token` and `imps`. A request to the public port with a foreign
  Host gets 403.

### Features

- **auth:** move the mcp oauth server to @zgeoff/mcp-auth
  ([#1020](https://github.com/zgeoff/impz/issues/1020))
  ([43922cf](https://github.com/zgeoff/impz/commit/43922cf2b0dae0c6a57fd5bc4c87c560e98a4b92))

## [6.12.0](https://github.com/zgeoff/impz/compare/v6.11.6...v6.12.0) (2026-11-11)

### Features

- **identity:** sign imp identity tokens in the credential broker
  ([#1003](https://github.com/zgeoff/impz/issues/1003))
  ([f4304cd](https://github.com/zgeoff/impz/commit/f4304cdd46306d7986c0a03704385020a8a73f20))

## [6.11.6](https://github.com/zgeoff/impz/compare/v6.11.5...v6.11.6) (2026-11-11)

### Bug Fixes

- **daemon:** log a sync after a database write that fails
  ([#686](https://github.com/zgeoff/impz/issues/686))
  ([03dc0a5](https://github.com/zgeoff/impz/commit/03dc0a5734e48e0e95a1c4aa34f7f48ce4aca1d2))

## [6.11.5](https://github.com/zgeoff/impz/compare/v6.11.4...v6.11.5) (2026-11-09)

### Bug Fixes

- **daemon:** give a builder exec 30 s to start ([#994](https://github.com/zgeoff/impz/issues/994))
  ([7244c9c](https://github.com/zgeoff/impz/commit/7244c9c759233e4502e498ec207b52ca64ad7b46))

## [6.11.4](https://github.com/zgeoff/impz/compare/v6.11.3...v6.11.4) (2026-11-09)

### Bug Fixes

- **daemon:** warm large guests after a sleep, and wait out a cold wake
  ([#991](https://github.com/zgeoff/impz/issues/991))
  ([054fe20](https://github.com/zgeoff/impz/commit/054fe20a23dd379d7991f024e6cff823dae0d919))

## [6.11.3](https://github.com/zgeoff/impz/compare/v6.11.2...v6.11.3) (2026-11-09)

### Bug Fixes

- **daemon:** send a resumed stream a reset after an older impd writes
  ([#981](https://github.com/zgeoff/impz/issues/981))
  ([41f0cde](https://github.com/zgeoff/impz/commit/41f0cdefa43721cfb529e0663dd3c0673f0d857a))

## [6.11.2](https://github.com/zgeoff/impz/compare/v6.11.1...v6.11.2) (2026-11-08)

### Bug Fixes

- **deps:** update module github.com/mdlayher/vsock to v1.4.0
  ([#978](https://github.com/zgeoff/impz/issues/978))
  ([f58de6f](https://github.com/zgeoff/impz/commit/f58de6fad8210ae7e9808383a7e10f3daeecc3e4))

## [6.11.1](https://github.com/zgeoff/impz/compare/v6.11.0...v6.11.1) (2026-11-08)

### Bug Fixes

- **ci:** pass a cancelled gate only when a newer run replaces it
  ([#974](https://github.com/zgeoff/impz/issues/974))
  ([4fb310d](https://github.com/zgeoff/impz/commit/4fb310d42185fec48afde872ce603c356a833df7))

## [6.11.0](https://github.com/zgeoff/impz/compare/v6.10.1...v6.11.0) (2026-11-08)

### Features

- **api:** resume the event stream from a seq cursor
  ([#969](https://github.com/zgeoff/impz/issues/969))
  ([712fa80](https://github.com/zgeoff/impz/commit/712fa8014b842f9ac189226de005b421299aff2d))
- **client:** resume the event watch from the last event it read
  ([#970](https://github.com/zgeoff/impz/issues/970))
  ([57c7bd9](https://github.com/zgeoff/impz/commit/57c7bd98805beabd15b58157deea91f496fc1362))
- **daemon:** write imp events to an outbox in the same transaction
  ([#968](https://github.com/zgeoff/impz/issues/968))
  ([ea82873](https://github.com/zgeoff/impz/commit/ea8287314a8f538d9bf343a5b175a57cc97c4604))

## [6.10.1](https://github.com/zgeoff/impz/compare/v6.10.0...v6.10.1) (2026-11-07)

### Bug Fixes

- **daemon:** let a priority image's builder use the kept memory
  ([#963](https://github.com/zgeoff/impz/issues/963))
  ([c8aad3a](https://github.com/zgeoff/impz/commit/c8aad3a98edffc2f65df81163deafce33cd341a5))

## [6.10.0](https://github.com/zgeoff/impz/compare/v6.9.1...v6.10.0) (2026-11-07)

### Features

- **api:** check the imp's id on a destroy ([#960](https://github.com/zgeoff/impz/issues/960))
  ([070cbc9](https://github.com/zgeoff/impz/commit/070cbc9ba8fac7b43c550e6301f667347d9dc04a))

## [6.9.1](https://github.com/zgeoff/impz/compare/v6.9.0...v6.9.1) (2026-11-07)

### Bug Fixes

- **cli:** count a sleeping priority imp's memory once in host placement
  ([#944](https://github.com/zgeoff/impz/issues/944))
  ([be99c00](https://github.com/zgeoff/impz/commit/be99c004b0392d9669f0f00cecf4996b33effd37))

## [6.9.0](https://github.com/zgeoff/impz/compare/v6.8.1...v6.9.0) (2026-11-07)

### Features

- **daemon:** warm a slept imp's memory file after a huge page sleep
  ([#936](https://github.com/zgeoff/impz/issues/936))
  ([496ce0e](https://github.com/zgeoff/impz/commit/496ce0e1b05f39015e21f2c75682cd1259ff1f33))

## [6.8.1](https://github.com/zgeoff/impz/compare/v6.8.0...v6.8.1) (2026-11-07)

### Bug Fixes

- **cli:** rank hosts without the memory kept for priority imps
  ([#938](https://github.com/zgeoff/impz/issues/938))
  ([c867ac5](https://github.com/zgeoff/impz/commit/c867ac58dfc4c9d6d2e680558f58adeb04a13256))

## [6.8.0](https://github.com/zgeoff/impz/compare/v6.7.1...v6.8.0) (2026-11-07)

### Features

- **api:** report the kept priority memory in system info
  ([#928](https://github.com/zgeoff/impz/issues/928))
  ([c352cdc](https://github.com/zgeoff/impz/commit/c352cdcb4ea8c22558aa580a711d6e27140ff1ab))

## [6.7.1](https://github.com/zgeoff/impz/compare/v6.7.0...v6.7.1) (2026-11-07)

### Bug Fixes

- **daemon:** keep memory for priority imps when others fill the budget
  ([#926](https://github.com/zgeoff/impz/issues/926))
  ([64aa960](https://github.com/zgeoff/impz/commit/64aa960b20fe9d5b52c3ada5161196f4affeff47))

## [6.7.0](https://github.com/zgeoff/impz/compare/v6.6.1...v6.7.0) (2026-11-06)

### Features

- **durable:** add a package with a sequenced event log
  ([#918](https://github.com/zgeoff/impz/issues/918))
  ([70dfe90](https://github.com/zgeoff/impz/commit/70dfe9006c7e29f6fc5c51752237746ef0e022c6))
- **durable:** add a reconciler runner ([#920](https://github.com/zgeoff/impz/issues/920))
  ([0e6cc9a](https://github.com/zgeoff/impz/commit/0e6cc9a6ba638e1bcf0848600d4a1c8c22da0262))
- **durable:** add operations that resume or undo after a restart
  ([#919](https://github.com/zgeoff/impz/issues/919))
  ([19f02d9](https://github.com/zgeoff/impz/commit/19f02d90afde98516f7433da8fe7dbd0ef59f1fb))

## [6.6.1](https://github.com/zgeoff/impz/compare/v6.6.0...v6.6.1) (2026-11-05)

### Bug Fixes

- **ci:** keep the memory sampler's read errors out of stderr
  ([#909](https://github.com/zgeoff/impz/issues/909))
  ([c9370d1](https://github.com/zgeoff/impz/commit/c9370d1ad18eab9bf92bdbb1f1db69cbc33c1bfc))

## [6.6.0](https://github.com/zgeoff/impz/compare/v6.5.0...v6.6.0) (2026-11-05)

### Features

- **daemon:** log the page handler's faults, blocks and time on a wake
  ([#896](https://github.com/zgeoff/impz/issues/896))
  ([2168736](https://github.com/zgeoff/impz/commit/216873687d0e85bcd97b0626c55f4bfbf9ed9c83))

### Bug Fixes

- **cli:** name bench imps by a --prefix that bench-wake.sh sets
  ([#898](https://github.com/zgeoff/impz/issues/898))
  ([60532c8](https://github.com/zgeoff/impz/commit/60532c815a74a2e96e68d0a849a3aa7d4f6299c4))

## [6.5.0](https://github.com/zgeoff/impz/compare/v6.4.2...v6.5.0) (2026-11-05)

### Features

- **daemon:** log host pressure stall and cpu steal with each cold start
  ([#891](https://github.com/zgeoff/impz/issues/891))
  ([6593995](https://github.com/zgeoff/impz/commit/6593995569f69263d93e99cbbad1f905b05a9669))

## [6.4.2](https://github.com/zgeoff/impz/compare/v6.4.1...v6.4.2) (2026-11-04)

### Bug Fixes

- **daemon:** keep the warm move trust flag until the ca push succeeds
  ([#867](https://github.com/zgeoff/impz/issues/867))
  ([cb0c77c](https://github.com/zgeoff/impz/commit/cb0c77c551cb8c332ff116aa474fab95171af0a3))

## [6.4.1](https://github.com/zgeoff/impz/compare/v6.4.0...v6.4.1) (2026-11-04)

### Bug Fixes

- **deps:** update module github.com/moby/sys/user to v0.5.0
  ([#854](https://github.com/zgeoff/impz/issues/854))
  ([bbeae1f](https://github.com/zgeoff/impz/commit/bbeae1f885f0d7c8b8dcf061263b81c3860a4386))
- **deps:** update patch updates ([#826](https://github.com/zgeoff/impz/issues/826))
  ([e7a062b](https://github.com/zgeoff/impz/commit/e7a062b114f4dbffc3efaef83c792c6a5f5bea09))

## [6.4.0](https://github.com/zgeoff/impz/compare/v6.3.2...v6.4.0) (2026-11-03)

### Features

- **api:** return the time of an imp's last proxied request
  ([#856](https://github.com/zgeoff/impz/issues/856))
  ([c79f12d](https://github.com/zgeoff/impz/commit/c79f12d24065333672eb515521bfd96ee0da9f10))

## [6.3.2](https://github.com/zgeoff/impz/compare/v6.3.1...v6.3.2) (2026-10-31)

### Bug Fixes

- **hooks:** exclude top-level paths from format-codemod too
  ([#815](https://github.com/zgeoff/impz/issues/815))
  ([2f7077f](https://github.com/zgeoff/impz/commit/2f7077fec1f6cbd3720393d132b3cc86b3cd151b))

## [6.3.1](https://github.com/zgeoff/impz/compare/v6.3.0...v6.3.1) (2026-10-31)

### Bug Fixes

- **deps:** update 2 packages, ignore 1 unfixed advisory
  ([#810](https://github.com/zgeoff/impz/issues/810))
  ([f2e2529](https://github.com/zgeoff/impz/commit/f2e2529699244b10e114d73f5eb637af88031d99))

## [6.3.0](https://github.com/zgeoff/impz/compare/v6.2.1...v6.3.0) (2026-10-30)

### Features

- **cli:** add impz bench to time creates, wakes and restores
  ([#793](https://github.com/zgeoff/impz/issues/793))
  ([870d42d](https://github.com/zgeoff/impz/commit/870d42d99e96a543ed4053f5ceaabc173e6690cf))

## [6.2.1](https://github.com/zgeoff/impz/compare/v6.2.0...v6.2.1) (2026-10-30)

### Bug Fixes

- **daemon:** favour foreground admissions and cap concurrent restores
  ([#794](https://github.com/zgeoff/impz/issues/794))
  ([79a03cf](https://github.com/zgeoff/impz/commit/79a03cf32622acb3ab683b906d68b2d19a93c755))

## [6.2.0](https://github.com/zgeoff/impz/compare/v6.1.1...v6.2.0) (2026-10-30)

### Features

- **images:** add a coder example image ([#788](https://github.com/zgeoff/impz/issues/788))
  ([fe573c4](https://github.com/zgeoff/impz/commit/fe573c48f30bc5db5d8023b45b1f1d440c610120))

## [6.1.1](https://github.com/zgeoff/impz/compare/v6.1.0...v6.1.1) (2026-10-29)

### Bug Fixes

- **daemon:** close five gaps in admission, locks, state, restore and lineage
  ([#787](https://github.com/zgeoff/impz/issues/787))
  ([2c5aad3](https://github.com/zgeoff/impz/commit/2c5aad3de9127a8a793a99486a54f5121b259ea3))
- **daemon:** keep ordinary-page guests in the memory outside the pool
  ([#789](https://github.com/zgeoff/impz/issues/789))
  ([8559750](https://github.com/zgeoff/impz/commit/8559750a3f6d4a01e0e62632d586a17ad56ef3fa))
- **daemon:** run the identity reset on every fork
  ([#784](https://github.com/zgeoff/impz/issues/784))
  ([5ae76d1](https://github.com/zgeoff/impz/commit/5ae76d18e5f00f8e41267dacd5ff0db5bf22e0ae))

## [6.1.0](https://github.com/zgeoff/impz/compare/v6.0.2...v6.1.0) (2026-10-29)

### Features

- **daemon:** relay a websocket to a granted host through the broker
  ([#781](https://github.com/zgeoff/impz/issues/781))
  ([c9d42ac](https://github.com/zgeoff/impz/commit/c9d42ace8e9dda69d17ef05921ad538cab7a9c67))
- **daemon:** restore and wake imps on huge pages through a page handler
  ([#779](https://github.com/zgeoff/impz/issues/779))
  ([5438f6e](https://github.com/zgeoff/impz/commit/5438f6ee2e3e6a7ba91d501782fb5dec30aac366))

## [6.0.2](https://github.com/zgeoff/impz/compare/v6.0.1...v6.0.2) (2026-10-28)

### Bug Fixes

- **deploy:** let impd bind its tailnet ports under Podman
  ([#773](https://github.com/zgeoff/impz/issues/773))
  ([69ecc04](https://github.com/zgeoff/impz/commit/69ecc040f93c85a9246b4c0547ef990c036ed3d5))

## [6.0.1](https://github.com/zgeoff/impz/compare/v6.0.0...v6.0.1) (2026-10-28)

### Bug Fixes

- run the skill-gate hook with bun --no-install ([#769](https://github.com/zgeoff/impz/issues/769))
  ([8648c6e](https://github.com/zgeoff/impz/commit/8648c6ee5d96565f95e0d7f764d7dd9adea29631))

### Performance Improvements

- **daemon:** lock boot template memory in the host page cache
  ([#766](https://github.com/zgeoff/impz/issues/766))
  ([4e5d6b4](https://github.com/zgeoff/impz/commit/4e5d6b49ecfa67a7458b7ab8c7cc35a214cc3d20))

## [6.0.0](https://github.com/zgeoff/impz/compare/v5.0.0...v6.0.0) (2026-10-26)

### ⚠ BREAKING CHANGES

- **nixos:** services.imp no longer enables virtualisation.docker; a host that needs Docker for
  something else enables it itself.
- **deploy:** imp-host runs under podman, not Docker, and deploy/compose.yaml is gone; run this
  release's upgrade.sh to move a Docker host.
- imp-host gets no Docker socket and runs no imp-docker-proxy; a compose file that still runs the
  proxy needs this release's imp-host service.

### Features

- **daemon:** fetch the builder image with oci-fetch, not host docker
  ([#721](https://github.com/zgeoff/impz/issues/721))
  ([7022828](https://github.com/zgeoff/impz/commit/702282801d66168b85c3bbc255e7d41d00494427))
- **deploy:** run imp-host under rootful podman ([#725](https://github.com/zgeoff/impz/issues/725))
  ([fdfe9b9](https://github.com/zgeoff/impz/commit/fdfe9b9b09014ba5bd67dc0f0053bd067ca7baac))
- **mcp:** describe only the tools the caller's scope exposes
  ([#749](https://github.com/zgeoff/impz/issues/749))
  ([383021b](https://github.com/zgeoff/impz/commit/383021bcef96ae7b0cc6e2dbd8e568a5dbfc4fd4))
- **nixos:** run imp-host under podman, with docker off
  ([#727](https://github.com/zgeoff/impz/issues/727))
  ([e9f3925](https://github.com/zgeoff/impz/commit/e9f392513b55785b1369fa6c79c0c917c7672880))

### Bug Fixes

- **deps:** update patch updates ([#744](https://github.com/zgeoff/impz/issues/744))
  ([66e5c76](https://github.com/zgeoff/impz/commit/66e5c76a2f170cffab6cbc8fae035cb21ffb91b7))
- **testing:** keep acme-client out of @impz/testing's dependencies
  ([#758](https://github.com/zgeoff/impz/issues/758))
  ([94b069f](https://github.com/zgeoff/impz/commit/94b069f01bef9529d00dfee4320c63b4c3405012))

### Code Refactoring

- remove the docker socket proxy ([#722](https://github.com/zgeoff/impz/issues/722))
  ([af39c43](https://github.com/zgeoff/impz/commit/af39c43aa13cbe5f9220af9084eb9c37ec0218b6))

## [5.0.0](https://github.com/zgeoff/impz/compare/v4.2.5...v5.0.0) (2026-10-26)

### ⚠ BREAKING CHANGES

- **api:** secrets.add refuses in its schema a field the kind does not take, such as rules on a
  preset, and secrets.list shows each stored secret as kind static or oauth. The older kind names
  github, anthropic, npm and custom still work in this release and go in the next major release: use
  the preset of that name, or kind static.

### Features

- **api:** take static and oauth secrets, with presets as data
  ([#718](https://github.com/zgeoff/impz/issues/718))
  ([9696e0a](https://github.com/zgeoff/impz/commit/9696e0a02b17430a431963e992cf76022edd39c3))
- **daemon:** store an env list on each secret, with the presets as data
  ([#717](https://github.com/zgeoff/impz/issues/717))
  ([5c4f4e8](https://github.com/zgeoff/impz/commit/5c4f4e878ab64081262843728ac944e4a9ff2724))

## [4.2.5](https://github.com/zgeoff/impz/compare/v4.2.4...v4.2.5) (2026-10-26)

### Bug Fixes

- **spike:** wake a uffd fault on a removed range, and skip it in fills
  ([#739](https://github.com/zgeoff/impz/issues/739))
  ([a8db735](https://github.com/zgeoff/impz/commit/a8db735e061b95b7b09df70eace0407aafbfe3f8))

## [4.2.4](https://github.com/zgeoff/impz/compare/v4.2.3...v4.2.4) (2026-10-25)

### Bug Fixes

- **daemon:** start a usage pass a full delay after every change
  ([#736](https://github.com/zgeoff/impz/issues/736))
  ([5da47f7](https://github.com/zgeoff/impz/commit/5da47f7261d127661fa8bdfefdfa7d44e97d0cb5))

## [4.2.3](https://github.com/zgeoff/impz/compare/v4.2.2...v4.2.3) (2026-10-25)

### Bug Fixes

- **spike:** treat a fault read after its range's removal as stale
  ([#731](https://github.com/zgeoff/impz/issues/731))
  ([3d28dca](https://github.com/zgeoff/impz/commit/3d28dca51287f11c320f88c7aec6491979eee123))

## [4.2.2](https://github.com/zgeoff/impz/compare/v4.2.1...v4.2.2) (2026-10-25)

### ⚠ BREAKING CHANGES

- **api:** upload a build context, then follow the build's stream
  ([#667](https://github.com/zgeoff/impz/issues/667))
- **daemon:** IMP_BUILD_ISOLATION is gone. impd ignores a leftover IMP_BUILD_ISOLATION=host and
  builds in builder imps; an image that only the host's Docker holds no longer adds.
- **geo-480:** the CLI is impz, not imp.
- **images:** releases no longer publish ghcr.io/zgeoff/imp-coder, and the repo no longer has
  images/dev. Published imp-coder tags stay on GHCR.
- **images:** under the default IMP_BUILD_ISOLATION=imp, imp image add pulls in a builder imp from a
  public registry, so an image that only the host's Docker engine has (such as one from a plain
  docker build) no longer adds; build it with imp image build, or set IMP_BUILD_ISOLATION=host for
  this release. Private registries do not pull in a builder.
- **images:** under the default IMP_BUILD_ISOLATION=imp, imp image add pulls in a builder imp from a
  public registry, so an image that only the host's Docker engine has (such as one from a plain
  docker build) no longer adds; build it with imp image build, or set IMP_BUILD_ISOLATION=host for
  this release. Private registries do not pull in a builder.
- **images:** under the default IMP_BUILD_ISOLATION=imp, imp image add pulls in a builder imp from a
  public registry, so an image that only the host's Docker engine has (such as one from a plain
  docker build) no longer adds; build it with imp image build, or set IMP_BUILD_ISOLATION=host for
  this release. Private registries do not pull in a builder.
- **images:** imp image build refuses a Dockerfile with a variable ($) in FROM, such as FROM
  ${BASE}; write the base image literally.

### Features

- **agent:** delegate the memory controller to each exec's cgroup
  ([#579](https://github.com/zgeoff/impz/issues/579))
  ([0510bab](https://github.com/zgeoff/impz/commit/0510bab6b1a14ac8ce8c08d349d225c0992f6145))
- **agent:** time the guest's boot steps, skip a no-op grow
  ([#540](https://github.com/zgeoff/impz/issues/540))
  ([592da9e](https://github.com/zgeoff/impz/commit/592da9edf52d9fd31f4593b63f30e8091966cc7c))
- **api:** declare the guest scratch folder in system.info
  ([#534](https://github.com/zgeoff/impz/issues/534))
  ([3600483](https://github.com/zgeoff/impz/commit/360048324346352369e0a35f4d167a793c4aa82c))
- **api:** upload a build context, then follow the build's stream
  ([#667](https://github.com/zgeoff/impz/issues/667))
  ([f6b6c62](https://github.com/zgeoff/impz/commit/f6b6c62412f673224116b12efcf5609f120a09de))
- **broker:** add a refreshing oauth secret kind ([#235](https://github.com/zgeoff/impz/issues/235))
  ([f625b1a](https://github.com/zgeoff/impz/commit/f625b1a6ffd10f5e1c023a8cb40555119788399a))
- **broker:** send a custom secret's requests to a set upstream
  ([#236](https://github.com/zgeoff/impz/issues/236))
  ([a16a6ff](https://github.com/zgeoff/impz/commit/a16a6ffc19f5c7e8f3b08f3f54d9fe8f0e0ef978))
- **client:** take an abort signal in the server version check
  ([#537](https://github.com/zgeoff/impz/issues/537))
  ([0fc3621](https://github.com/zgeoff/impz/commit/0fc36217b0245f7a428ff3b463777184649abf31))
- **daemon:** build images only in builder imps ([#647](https://github.com/zgeoff/impz/issues/647))
  ([92438de](https://github.com/zgeoff/impz/commit/92438de8b5cc8d302a1ced98c5fe74a480fef278))
- **daemon:** evict unused images under storage pressure
  ([#582](https://github.com/zgeoff/impz/issues/582))
  ([1d015f9](https://github.com/zgeoff/impz/commit/1d015f904453d709f78647fe474016c1fc984a67))
- **daemon:** let an image-prefix token pin and unpin its images
  ([#683](https://github.com/zgeoff/impz/issues/683))
  ([d178ced](https://github.com/zgeoff/impz/commit/d178ced66ea61db368406a9e4e2472bc39faa116))
- **egress:** a public egress policy that reaches the internet only
  ([#180](https://github.com/zgeoff/impz/issues/180))
  ([9a5b63b](https://github.com/zgeoff/impz/commit/9a5b63b65a8ad2abe2be6fc21f06aba270141c10))
- **exec:** a broker requirement that refuses an exec before it starts
  ([#177](https://github.com/zgeoff/impz/issues/177))
  ([06fb3ea](https://github.com/zgeoff/impz/commit/06fb3ea5cc9572f58da7bba43b2eb0206f6cb270))
- **geo-1059:** enforce impd's zfs module requirement
  ([#424](https://github.com/zgeoff/impz/issues/424))
  ([93e4acb](https://github.com/zgeoff/impz/commit/93e4acb13eef83d09fcc9843cb93c1341e39c74a))
- **geo-1060:** add better-auth's tables to impd's database
  ([#437](https://github.com/zgeoff/impz/issues/437))
  ([318c03d](https://github.com/zgeoff/impz/commit/318c03de24f5404925f91424da15a7fd5e0f3872))
- **geo-1060:** drop the oauth tables better-auth replaced
  ([#496](https://github.com/zgeoff/impz/issues/496))
  ([459e3e0](https://github.com/zgeoff/impz/commit/459e3e0f78f393d3718f954fc7e12869b33df4f4))
- **geo-1060:** run the public mcp route's oauth on better-auth
  ([#438](https://github.com/zgeoff/impz/issues/438))
  ([94fc23d](https://github.com/zgeoff/impz/commit/94fc23d04703887e82213b8a3de6e05d2dcbfc02))
- **geo-1062:** gate the cli's --json output as a contract
  ([#429](https://github.com/zgeoff/impz/issues/429))
  ([7056932](https://github.com/zgeoff/impz/commit/70569329761672185e312afa8e2191083668f88a))
- **geo-1224:** add system.features and read vm memory at once
  ([#454](https://github.com/zgeoff/impz/issues/454))
  ([d74026b](https://github.com/zgeoff/impz/commit/d74026b2317ed0ebcc990f2d7f7bb5d72ffa13f8))
- **geo-179:** give impd read-only files in the guest
  ([#369](https://github.com/zgeoff/impz/issues/369))
  ([89b194c](https://github.com/zgeoff/impz/commit/89b194c3f7de63efc4415e2cd614f1a655d590dd))
- **geo-204:** stream image build progress and step output
  ([#389](https://github.com/zgeoff/impz/issues/389))
  ([68259c3](https://github.com/zgeoff/impz/commit/68259c36a787322f692264b65c56e3b8aae07490))
- **geo-283:** limit a grant to given methods and paths
  ([#364](https://github.com/zgeoff/impz/issues/364))
  ([df41eaf](https://github.com/zgeoff/impz/commit/df41eaf659bfdd945dae4c738fdb6ed5d06e2565))
- **geo-286:** audit the requests the broker refuses
  ([#360](https://github.com/zgeoff/impz/issues/360))
  ([e22db93](https://github.com/zgeoff/impz/commit/e22db93242332b22e696367ba4706a7b5c1fa76c))
- **geo-367:** give the client every impd wire protocol
  ([#469](https://github.com/zgeoff/impz/issues/469))
  ([0681219](https://github.com/zgeoff/impz/commit/068121940c93f6cebf3de54e9d906f15b107566e))
- **geo-367:** run the cli on gunshi ([#472](https://github.com/zgeoff/impz/issues/472))
  ([11cc460](https://github.com/zgeoff/impz/commit/11cc460a621e0e768b422409f564e565b08cde06))
- **geo-480:** rename the cli, packages and release assets to impz
  ([#397](https://github.com/zgeoff/impz/issues/397))
  ([df985e2](https://github.com/zgeoff/impz/commit/df985e29d3b875f57fc55299bbf9ffcf62915ebb))
- **geo-498:** let a scoped token add its own pinned images
  ([#358](https://github.com/zgeoff/impz/issues/358))
  ([cfe2c3f](https://github.com/zgeoff/impz/commit/cfe2c3f306c21772f7e3e79b78e26b88650bcbaf))
- **geo-534:** leave an imp created with backup off out of every backup
  ([#327](https://github.com/zgeoff/impz/issues/327))
  ([416a8cc](https://github.com/zgeoff/impz/commit/416a8ccaae89f660031acdbfb0e174d3890adbca))
- **geo-630:** back up impd's database to restore tokens and secrets
  ([#328](https://github.com/zgeoff/impz/issues/328))
  ([2a11f22](https://github.com/zgeoff/impz/commit/2a11f228bbc03a9c28738e4d28fd6423a75af0c5))
- **geo-862:** warn when the zfs module has the zfs_uiomove bug
  ([#384](https://github.com/zgeoff/impz/issues/384))
  ([a45d299](https://github.com/zgeoff/impz/commit/a45d2993e5dcd3cbd814939f17654375b6ca8b28))
- **geo-880:** let an exec drop cap_sys_admin from its process tree
  ([#427](https://github.com/zgeoff/impz/issues/427))
  ([73c1a6b](https://github.com/zgeoff/impz/commit/73c1a6b4e8d5ffea79d830a95df12f7de9345fff))
- **host:** join a headscale tailnet with a tagged pre-auth key
  ([#636](https://github.com/zgeoff/impz/issues/636))
  ([02509f2](https://github.com/zgeoff/impz/commit/02509f257838d019356726b28dfdabad82eb427b))
- **images:** add gh to the coder image ([#218](https://github.com/zgeoff/impz/issues/218))
  ([3f3a053](https://github.com/zgeoff/impz/commit/3f3a053f9603b13e3b4afc433fd257b6bdfcecd0))
- **images:** build images in a disposable builder imp
  ([#194](https://github.com/zgeoff/impz/issues/194))
  ([b29b883](https://github.com/zgeoff/impz/commit/b29b8832c4b6274f3749d4af47de24ecfe435b92))
- **images:** build with BuildKit through the socket proxy, bound to inspected images
  ([#163](https://github.com/zgeoff/impz/issues/163))
  ([51df459](https://github.com/zgeoff/impz/commit/51df459d63b85426e419294b3410fe10a3bf7c64))
- **images:** publish imp-base as the only image ([#226](https://github.com/zgeoff/impz/issues/226))
  ([461ff88](https://github.com/zgeoff/impz/commit/461ff882840e88b9e6d9fbbc6032118f5d8840e1))
- **images:** publish imp-coder, a small image for running a coding agent
  ([#176](https://github.com/zgeoff/impz/issues/176))
  ([f7bfd1b](https://github.com/zgeoff/impz/commit/f7bfd1b47defa7f5fa5b3ddcde951049ee27b89b))
- **images:** pull added images in a disposable builder imp
  ([#198](https://github.com/zgeoff/impz/issues/198))
  ([ca6dc4d](https://github.com/zgeoff/impz/commit/ca6dc4d55fb2028433e8bc668a4ebc5cbf9e3662))
- **mcp:** an OAuth sign-in for a default-off public /mcp route
  ([#190](https://github.com/zgeoff/impz/issues/190))
  ([4b92ed3](https://github.com/zgeoff/impz/commit/4b92ed3cd8053b3f63b04b62162b3ab783e13120))
- **ops:** copy the database safely while impd runs, and document a restore
  ([#184](https://github.com/zgeoff/impz/issues/184))
  ([e29ea05](https://github.com/zgeoff/impz/commit/e29ea05de8250a02b958140b1183082910ee026c))
- **release:** publish the imp base image to ghcr
  ([#158](https://github.com/zgeoff/impz/issues/158))
  ([4b3f4fc](https://github.com/zgeoff/impz/commit/4b3f4fc940b95b043da3efded10d3c5fec54a29d))
- **security:** let scoped tokens manage selected secret grants
  ([#154](https://github.com/zgeoff/impz/issues/154))
  ([9145ae6](https://github.com/zgeoff/impz/commit/9145ae68e1afc2cb4a4f6775e50466cce4e06ae1))
- **sessions:** opt-in durable output logs, kept on the host
  ([#178](https://github.com/zgeoff/impz/issues/178))
  ([724ffa2](https://github.com/zgeoff/impz/commit/724ffa230bf2d6d215a33342b93661980942bcee))
- **testing:** publish impd's test harness as @impz/testing
  ([#687](https://github.com/zgeoff/impz/issues/687))
  ([91b5db3](https://github.com/zgeoff/impz/commit/91b5db33dad21664e94374a08dc64327b00d9bca))
- **tokens:** change a token's grantable list without a new secret
  ([#221](https://github.com/zgeoff/impz/issues/221))
  ([da3b8a0](https://github.com/zgeoff/impz/commit/da3b8a001bb91f824365ba190cf197956165b72e))

### Bug Fixes

- **agent:** keep reading host frames after an exec's session ends
  ([#187](https://github.com/zgeoff/impz/issues/187))
  ([282a085](https://github.com/zgeoff/impz/commit/282a085f861bf8840150e49572ad9a7effa36810))
- **agent:** set a session's previous before its name frees
  ([#614](https://github.com/zgeoff/impz/issues/614))
  ([ec43c0c](https://github.com/zgeoff/impz/commit/ec43c0c423b48cd3ccf7a67d3a773cdc9ee4bbce))
- **api:** refuse a secret rule whose header overrides the method
  ([#649](https://github.com/zgeoff/impz/issues/649))
  ([d808882](https://github.com/zgeoff/impz/commit/d808882c1576a2f8cf25e7b6a36aa330f058ca82))
- **broker:** keep secret value files that no row names instead of deleting them
  ([#188](https://github.com/zgeoff/impz/issues/188))
  ([9fb32a7](https://github.com/zgeoff/impz/commit/9fb32a7145c9eb42ec28362dcec9a894311018cb))
- **ci:** read zod 4.6 json schema forms in the breaking-change gate
  ([#573](https://github.com/zgeoff/impz/issues/573))
  ([93249da](https://github.com/zgeoff/impz/commit/93249da72a15f35c650c7f90b6e4c0e47d7b44fc))
- **client:** send large stdin in small frames, and keep a fast command's exit
  ([#216](https://github.com/zgeoff/impz/issues/216))
  ([ed5e36a](https://github.com/zgeoff/impz/commit/ed5e36a3dadccd11930fc7fa131e6e840c3ebb54))
- **daemon:** keep a deleted ended session log from being logged again
  ([#675](https://github.com/zgeoff/impz/issues/675))
  ([a00bf06](https://github.com/zgeoff/impz/commit/a00bf06facced63fa5b35a694cb4668d168e909e))
- **daemon:** keep stale session log work off a re-created imp's logs
  ([#197](https://github.com/zgeoff/impz/issues/197))
  ([36edfa8](https://github.com/zgeoff/impz/commit/36edfa8ee28bf976c71f8d8b0e18a2ff21dc54aa))
- **daemon:** log a proxied stream that the imp closes through logtape
  ([#544](https://github.com/zgeoff/impz/issues/544))
  ([5db1ff5](https://github.com/zgeoff/impz/commit/5db1ff5f52cb6c3a95e86fe3dabaf386d71e290f))
- **daemon:** log upstream stream cuts in the broker and docker proxy
  ([#591](https://github.com/zgeoff/impz/issues/591))
  ([05ead41](https://github.com/zgeoff/impz/commit/05ead411022098e59f10aaca76f00b1887506833))
- **daemon:** refuse a failed code verifier with invalid_grant
  ([#660](https://github.com/zgeoff/impz/issues/660))
  ([1c3783a](https://github.com/zgeoff/impz/commit/1c3783a25076c7132c98c619d135b875081ef754))
- **daemon:** refuse a move mark change the transition table lacks
  ([#519](https://github.com/zgeoff/impz/issues/519))
  ([49ebd4f](https://github.com/zgeoff/impz/commit/49ebd4fb16cbb1b182849fd5e0134d18cc4d2b27))
- **daemon:** reuse the image a host holds when an imp moves back to it
  ([#671](https://github.com/zgeoff/impz/issues/671))
  ([d2c0dd1](https://github.com/zgeoff/impz/commit/d2c0dd1ec160f3f8d8ead59a40d1c71d048f95d3))
- **daemon:** say a follow's imp sleeps after a step held it running
  ([#543](https://github.com/zgeoff/impz/issues/543))
  ([315caaf](https://github.com/zgeoff/impz/commit/315caaf74ed601c2f2966fbbe742cc73cbc694ea))
- **daemon:** stop resending the preallocated tail of a received disk
  ([#645](https://github.com/zgeoff/impz/issues/645))
  ([72ab134](https://github.com/zgeoff/impz/commit/72ab134af2c3b54efa69fae3f4c88ccd0b99ca74))
- **daemon:** wait for the OAuth context before createMcpAuth returns
  ([#709](https://github.com/zgeoff/impz/issues/709))
  ([7360bbb](https://github.com/zgeoff/impz/commit/7360bbb11492e8a7a0fd581facaf2c8ce3a623db))
- **deploy:** run the image of the deploy files' own release
  ([#153](https://github.com/zgeoff/impz/issues/153))
  ([a84a70c](https://github.com/zgeoff/impz/commit/a84a70cf4147ad2e1d76ccbd1c17780d663f09d5))
- **deps:** drop the stale zod 4.6.5 copies from bun.lock
  ([#665](https://github.com/zgeoff/impz/issues/665))
  ([c639483](https://github.com/zgeoff/impz/commit/c639483e54693b012b0d416ced9cceea6f654ed8))
- **deps:** pin source-map-js 1.2.2 past its advisory
  ([#219](https://github.com/zgeoff/impz/issues/219))
  ([1c6e7ad](https://github.com/zgeoff/impz/commit/1c6e7ad9014776b534893d0e906d4e763ae847de))
- **deps:** update fast-uri, ignore 1 unfixed advisory
  ([#666](https://github.com/zgeoff/impz/issues/666))
  ([b18c568](https://github.com/zgeoff/impz/commit/b18c56845132663b34ba3ec0d480c9ed6550ba3c))
- **deps:** update follow-redirects to fix advisories
  ([#562](https://github.com/zgeoff/impz/issues/562))
  ([183e39d](https://github.com/zgeoff/impz/commit/183e39d8d406264295fc0797892dae51644a7611))
- **deps:** update module github.com/moby/buildkit to v0.31.1 [security]
  ([#461](https://github.com/zgeoff/impz/issues/461))
  ([c7af091](https://github.com/zgeoff/impz/commit/c7af091ff1760c20e387327d299f1711605982da))
- **deps:** update module github.com/moby/buildkit to v0.34.0
  ([#504](https://github.com/zgeoff/impz/issues/504))
  ([4028170](https://github.com/zgeoff/impz/commit/4028170668d978fec5aeb904b08a317077a3cb49))
- **deps:** update module golang.org/x/sys to v0.49.0
  ([#505](https://github.com/zgeoff/impz/issues/505))
  ([063f81e](https://github.com/zgeoff/impz/commit/063f81e1d02e5d4b49b81ea34db04cc3127ce497))
- **deps:** update module golang.org/x/term to v0.47.0
  ([#513](https://github.com/zgeoff/impz/issues/513))
  ([ed978e1](https://github.com/zgeoff/impz/commit/ed978e1910897d38f265325c9eba726ae761605e))
- **e2e:** keep the ssh-agent socket under the unix socket path limit
  ([#644](https://github.com/zgeoff/impz/issues/644))
  ([93ba146](https://github.com/zgeoff/impz/commit/93ba146781fb1419f30efc0ca588d4d3f3b58804))
- **egress:** keep impd up when a resolver socket gets a refusal
  ([#193](https://github.com/zgeoff/impz/issues/193))
  ([f516cc0](https://github.com/zgeoff/impz/commit/f516cc00252f6944641d578ebf183078b54b5636))
- **geo-1027:** read saved hosts when the old token file cannot move
  ([#408](https://github.com/zgeoff/impz/issues/408))
  ([d1264df](https://github.com/zgeoff/impz/commit/d1264df442ae1323f2bd93583d7144fb317c4253))
- **geo-1036:** give the feed, wake and state writes one owner each
  ([#416](https://github.com/zgeoff/impz/issues/416))
  ([ed09426](https://github.com/zgeoff/impz/commit/ed09426cd440097af5ba387cac03fbb099fb08c2))
- **geo-1061:** point dev and e2e scripts at impz's imp-e2e vault
  ([#407](https://github.com/zgeoff/impz/issues/407))
  ([4b1831e](https://github.com/zgeoff/impz/commit/4b1831e5489b8c984559cda5fad0a1076e292bbd))
- **geo-1150:** write only impz's formula to the homebrew tap
  ([#432](https://github.com/zgeoff/impz/issues/432))
  ([2d1c8e1](https://github.com/zgeoff/impz/commit/2d1c8e1d16f9663615962dd18030d6f966bf4dcb))
- **geo-1213:** keep imp-host's env file in tmpfs, off the system disk
  ([#451](https://github.com/zgeoff/impz/issues/451))
  ([43afedb](https://github.com/zgeoff/impz/commit/43afedb737515aaf5ebd7a668ee13d2e606a459e))
- **geo-1220:** refresh an oauth secret when its granted host answers 401
  ([#450](https://github.com/zgeoff/impz/issues/450))
  ([8bf1d0e](https://github.com/zgeoff/impz/commit/8bf1d0e1770cef9b3ab8799d325427b22d2e5f18))
- **geo-1269:** keep the broker audit row of a request past its imp
  ([#501](https://github.com/zgeoff/impz/issues/501))
  ([b941a79](https://github.com/zgeoff/impz/commit/b941a79bfdc083f7cde1413535a044b1c789deda))
- **geo-1287:** name no 1Password vault in scripts or docs
  ([#512](https://github.com/zgeoff/impz/issues/512))
  ([31642fe](https://github.com/zgeoff/impz/commit/31642fe535c257e1b5e41c68d0001004cc068789))
- **geo-135:** assert the exact path the zfs host test passes to sudo
  ([#269](https://github.com/zgeoff/impz/issues/269))
  ([9f192ca](https://github.com/zgeoff/impz/commit/9f192ca9bc19e01cf2f45b8bde31b8d13eb66337))
- **geo-135:** report a refused resolver reply instead of ending impd
  ([#274](https://github.com/zgeoff/impz/issues/274))
  ([afc2a45](https://github.com/zgeoff/impz/commit/afc2a45563f2288d56204aa07f246b71e22c7270))
- **geo-135:** wait for the leader's trap before sending sigusr1
  ([#245](https://github.com/zgeoff/impz/issues/245))
  ([3aa85bb](https://github.com/zgeoff/impz/commit/3aa85bb4b0e00bcce1233092077bee28ed9723a2))
- **geo-135:** wait for the session-log tap instead of sleeping
  ([#256](https://github.com/zgeoff/impz/issues/256))
  ([45095e5](https://github.com/zgeoff/impz/commit/45095e5874ed6df368d805a6988f5821ad5c49bf))
- **geo-455:** show the upgrade hint for an impd without the stream
  ([#376](https://github.com/zgeoff/impz/issues/376))
  ([ec54752](https://github.com/zgeoff/impz/commit/ec5475296e9a4fda742a95c0c576f37bd7a33de1))
- **geo-456:** count a pool as using the image only on an equal vdev path
  ([#371](https://github.com/zgeoff/impz/issues/371))
  ([16777fc](https://github.com/zgeoff/impz/commit/16777fc3d8f79e0bb383eaa4072d0f45901b5ab6))
- **geo-457:** count a growing hold's written bytes once
  ([#375](https://github.com/zgeoff/impz/issues/375))
  ([81a035b](https://github.com/zgeoff/impz/commit/81a035b3face359d26e6bdd15c52c81f7247062c))
- **geo-458:** log a refused resolver reply to a guest that went
  ([#372](https://github.com/zgeoff/impz/issues/372))
  ([b432e13](https://github.com/zgeoff/impz/commit/b432e138e6c498bfa90a6f5785ebf643dd0c449f))
- **geo-460:** wait for a killed vm that is still exiting
  ([#380](https://github.com/zgeoff/impz/issues/380))
  ([de5abf4](https://github.com/zgeoff/impz/commit/de5abf470021041166172afff276c6922f03af11))
- **geo-477:** bind the snapshot's own drive into a jailed wake
  ([#325](https://github.com/zgeoff/impz/issues/325))
  ([dc76759](https://github.com/zgeoff/impz/commit/dc76759a64f90c05f279f8b616142f08196a71df))
- **geo-729:** grow a guest once per need ([#333](https://github.com/zgeoff/impz/issues/333))
  ([59a5398](https://github.com/zgeoff/impz/commit/59a5398abe60fa3cebeb1d0d3430a94f0d02686d))
- **geo-743:** stop memory control leaking grows or missing reclaims
  ([#337](https://github.com/zgeoff/impz/issues/337))
  ([92341f0](https://github.com/zgeoff/impz/commit/92341f05d6b580587acaef2d49b54547f06c6274))
- **geo-757:** combine an intersection's constraints in the break check
  ([#344](https://github.com/zgeoff/impz/issues/344))
  ([eabbbc3](https://github.com/zgeoff/impz/commit/eabbbc33ec96e6825f30eee0623e3955aa0b4f5e))
- **geo-809:** intersect an intersection's enums in the break check
  ([#351](https://github.com/zgeoff/impz/issues/351))
  ([d11743e](https://github.com/zgeoff/impz/commit/d11743e9408c05e86ca5592ec5a6beafbe14e6f2))
- **geo-821:** move latest under one lock across release runs
  ([#361](https://github.com/zgeoff/impz/issues/361))
  ([7139aac](https://github.com/zgeoff/impz/commit/7139aacbeb5e3aa8d3c21d00b3861e6209fa4453))
- **geo-832:** keep a pool that a kernel oops in zfs holds
  ([#367](https://github.com/zgeoff/impz/issues/367))
  ([b3dbfa7](https://github.com/zgeoff/impz/commit/b3dbfa787d9a62b806c13a6980a133de8f36792f))
- **geo-846:** encode a warm move's snapshot record as meta.json does
  ([#368](https://github.com/zgeoff/impz/issues/368))
  ([831f40f](https://github.com/zgeoff/impz/commit/831f40f9fc6bfbcf24a903c866352205e8bd64d1))
- **geo-863:** hold an imp a kernel oops killed until a reboot
  ([#374](https://github.com/zgeoff/impz/issues/374))
  ([ec2c03d](https://github.com/zgeoff/impz/commit/ec2c03df7cb3edc3298e27932f3de7d17422fa46))
- **geo-889:** hold only the vm whose thread a kernel oops killed
  ([#412](https://github.com/zgeoff/impz/issues/412))
  ([e641930](https://github.com/zgeoff/impz/commit/e6419300a9310d4f42d2c0d23f583aae58cf0155))
- **geo-899:** keep kernel oops holds when the taint flag is unreadable
  ([#383](https://github.com/zgeoff/impz/issues/383))
  ([d9d5957](https://github.com/zgeoff/impz/commit/d9d595728604a9a192fa4cd8282b21d89631535d))
- **geo-900:** push a wide directory's subdirectories one at a time
  ([#385](https://github.com/zgeoff/impz/issues/385))
  ([9bd8770](https://github.com/zgeoff/impz/commit/9bd877066d750be85fb86f03920b485d41a86f71))
- **geo-908:** clear a kernel oops hold that an earlier boot recorded
  ([#388](https://github.com/zgeoff/impz/issues/388))
  ([c97136e](https://github.com/zgeoff/impz/commit/c97136ea39bd5e81b37802ece016948edfdbd075))
- **geo-942:** keep the impz rename from stranding a config or breaking an install
  ([#401](https://github.com/zgeoff/impz/issues/401))
  ([af73a97](https://github.com/zgeoff/impz/commit/af73a970bf15251a671f482ff96a7fe2808f44ec))
- **geo-979:** drop method-override headers on a filtered grant
  ([#402](https://github.com/zgeoff/impz/issues/402))
  ([0dac0aa](https://github.com/zgeoff/impz/commit/0dac0aa4f04763f0adb719538ee27da89406d06d))
- **geo-988:** check the lifecycle table and moves at every state lock
  ([#414](https://github.com/zgeoff/impz/issues/414))
  ([dff578f](https://github.com/zgeoff/impz/commit/dff578f82a0d46f389de1082ce0a6f5f864abd8d))
- **geo-990:** give every long-silent call a keepalive or a deadline
  ([#410](https://github.com/zgeoff/impz/issues/410))
  ([5e99b5c](https://github.com/zgeoff/impz/commit/5e99b5cef56a3aeaf4963ecf8ac943405ecea325))
- **geo-992:** point code citations at the split docs and check them
  ([#404](https://github.com/zgeoff/impz/issues/404))
  ([021349d](https://github.com/zgeoff/impz/commit/021349d5fc36d26875ae19e04e3b6cf309f5c032))
- **https:** warn when the public ip is not an internet address
  ([#192](https://github.com/zgeoff/impz/issues/192))
  ([f344390](https://github.com/zgeoff/impz/commit/f3443907363b59e21753532ba0db1499310ea8f2))
- **images:** a docker proxy refusal reaches the client as BAD_REQUEST
  ([#179](https://github.com/zgeoff/impz/issues/179))
  ([0f080a2](https://github.com/zgeoff/impz/commit/0f080a2db45e6579e854cacc588cf878eef554da))
- **images:** build dev and hello on the published base by digest
  ([#160](https://github.com/zgeoff/impz/issues/160))
  ([e73c42b](https://github.com/zgeoff/impz/commit/e73c42b54965255d53d882f40bb2650a8484613c))
- **images:** drop a build's rootfs when its row fails or is cancelled
  ([#203](https://github.com/zgeoff/impz/issues/203))
  ([3bddbac](https://github.com/zgeoff/impz/commit/3bddbacb2afd2f5623947452cb977aa2eec60e6b))
- **images:** hold room for the rootfs journal in a build's disk hold
  ([#229](https://github.com/zgeoff/impz/issues/229))
  ([5c757c7](https://github.com/zgeoff/impz/commit/5c757c7a03247cc15f63201162394740fe507a60))
- **images:** leave no work directory when docker create fails
  ([#227](https://github.com/zgeoff/impz/issues/227))
  ([9353e10](https://github.com/zgeoff/impz/commit/9353e10776cf6283d2b2f05f851caf91060799dd))
- **images:** let a build stay silent past 360 s on the way to the engine
  ([#213](https://github.com/zgeoff/impz/issues/213))
  ([935b064](https://github.com/zgeoff/impz/commit/935b064371011eb9b74175fc876d24e762f9085f))
- **images:** stream build events so a long build outlives the fetch
  ([#174](https://github.com/zgeoff/impz/issues/174))
  ([73de198](https://github.com/zgeoff/impz/commit/73de19871a4e6bfe198859a91ed15c80424daff0)),
  closes [#162](https://github.com/zgeoff/impz/issues/162)
- **images:** stream images.add and on-host builds past fetch timeouts
  ([#181](https://github.com/zgeoff/impz/issues/181))
  ([f1b42a8](https://github.com/zgeoff/impz/commit/f1b42a8f1b5d6ddf83ccd5a38ae1f93ad140f527))
- **images:** time out the builder image pull, and let callers leave it
  ([#201](https://github.com/zgeoff/impz/issues/201))
  ([c8f7504](https://github.com/zgeoff/impz/commit/c8f7504c80f346b84a220eb3d14389434ca20f7f))
- **images:** write image.json without following links in the image
  ([#196](https://github.com/zgeoff/impz/issues/196))
  ([3d4541a](https://github.com/zgeoff/impz/commit/3d4541a1a25b5d1238050bfb5b9efc7c172ea884))
- **security:** a scoped token's fork copies only the grants it could make
  ([#172](https://github.com/zgeoff/impz/issues/172))
  ([eef2ec8](https://github.com/zgeoff/impz/commit/eef2ec8dd50580820650e7aecce6927758c7c069))
- **storage:** count disk usage after stops, sleeps and resizes
  ([#166](https://github.com/zgeoff/impz/issues/166))
  ([dce9a74](https://github.com/zgeoff/impz/commit/dce9a742c27836c22e90075b2e0577f41f838be8))
- **storage:** count disk usage when a move lands
  ([#183](https://github.com/zgeoff/impz/issues/183))
  ([3223f05](https://github.com/zgeoff/impz/commit/3223f0528949c479712a85ed5c3147b5e165d29d))

### Performance Improvements

- **agent:** cache the agent binary before a boot template parks
  ([#626](https://github.com/zgeoff/impz/issues/626))
  ([ad24cdb](https://github.com/zgeoff/impz/commit/ad24cdb9320eb6f5c5eb885a41585df8bd278d3f))
- **agent:** cut the guest's steps after a boot template claim
  ([#593](https://github.com/zgeoff/impz/issues/593))
  ([2b72f87](https://github.com/zgeoff/impz/commit/2b72f87b11621d90ace9f72e8662afaf6d2799d4))
- **daemon:** admit without a page walk while ram is far under budget
  ([#637](https://github.com/zgeoff/impz/issues/637))
  ([d38d41b](https://github.com/zgeoff/impz/commit/d38d41b32820c141580ef69d950fa7cd0ed1500f))
- **daemon:** sleep a woken imp with a diff snapshot
  ([#495](https://github.com/zgeoff/impz/issues/495))
  ([53579f1](https://github.com/zgeoff/impz/commit/53579f1c79618e86d075215f14f9a4736d64a6a3))

### Documentation

- **release:** say how to recover a release that fails to tag
  ([#729](https://github.com/zgeoff/impz/issues/729))
  ([58c6a23](https://github.com/zgeoff/impz/commit/58c6a23fc85f5ca1e548f08b49df1f7414675b13))
- **release:** say how to release refactor-only commits
  ([#724](https://github.com/zgeoff/impz/issues/724))
  ([4daf646](https://github.com/zgeoff/impz/commit/4daf6462131c093bf242965358e0232c9c7c97fa))

### Miscellaneous Chores

- release 1.0.0 ([#331](https://github.com/zgeoff/impz/issues/331))
  ([a7f7cb2](https://github.com/zgeoff/impz/commit/a7f7cb2b4a53b9f393a879dfbfe597c471ca3cdb))

## [4.2.1](https://github.com/zgeoff/impz/compare/v4.2.0...v4.2.1) (2026-10-24)

### Bug Fixes

- **daemon:** wait for the OAuth context before createMcpAuth returns
  ([#709](https://github.com/zgeoff/impz/issues/709))
  ([7360bbb](https://github.com/zgeoff/impz/commit/7360bbb11492e8a7a0fd581facaf2c8ce3a623db))

## [4.2.0](https://github.com/zgeoff/impz/compare/v4.1.0...v4.2.0) (2026-10-24)

### Features

- **testing:** publish impd's test harness as @impz/testing
  ([#687](https://github.com/zgeoff/impz/issues/687))
  ([91b5db3](https://github.com/zgeoff/impz/commit/91b5db33dad21664e94374a08dc64327b00d9bca))

## [4.1.0](https://github.com/zgeoff/impz/compare/v4.0.0...v4.1.0) (2026-10-24)

### Features

- **daemon:** let an image-prefix token pin and unpin its images
  ([#683](https://github.com/zgeoff/impz/issues/683))
  ([d178ced](https://github.com/zgeoff/impz/commit/d178ced66ea61db368406a9e4e2472bc39faa116))

## [4.0.0](https://github.com/zgeoff/impz/compare/v3.0.2...v4.0.0) (2026-10-24)

### ⚠ BREAKING CHANGES

- **api:** upload a build context, then follow the build's stream
  ([#667](https://github.com/zgeoff/impz/issues/667))

### Features

- **api:** upload a build context, then follow the build's stream
  ([#667](https://github.com/zgeoff/impz/issues/667))
  ([f6b6c62](https://github.com/zgeoff/impz/commit/f6b6c62412f673224116b12efcf5609f120a09de))

### Bug Fixes

- **daemon:** keep a deleted ended session log from being logged again
  ([#675](https://github.com/zgeoff/impz/issues/675))
  ([a00bf06](https://github.com/zgeoff/impz/commit/a00bf06facced63fa5b35a694cb4668d168e909e))
- **daemon:** reuse the image a host holds when an imp moves back to it
  ([#671](https://github.com/zgeoff/impz/issues/671))
  ([d2c0dd1](https://github.com/zgeoff/impz/commit/d2c0dd1ec160f3f8d8ead59a40d1c71d048f95d3))

## [3.0.2](https://github.com/zgeoff/impz/compare/v3.0.1...v3.0.2) (2026-10-24)

### Bug Fixes

- **deps:** drop the stale zod 4.6.5 copies from bun.lock
  ([#665](https://github.com/zgeoff/impz/issues/665))
  ([c639483](https://github.com/zgeoff/impz/commit/c639483e54693b012b0d416ced9cceea6f654ed8))
- **deps:** update fast-uri, ignore 1 unfixed advisory
  ([#666](https://github.com/zgeoff/impz/issues/666))
  ([b18c568](https://github.com/zgeoff/impz/commit/b18c56845132663b34ba3ec0d480c9ed6550ba3c))

## [3.0.1](https://github.com/zgeoff/impz/compare/v3.0.0...v3.0.1) (2026-10-23)

### Bug Fixes

- **daemon:** refuse a failed code verifier with invalid_grant
  ([#660](https://github.com/zgeoff/impz/issues/660))
  ([1c3783a](https://github.com/zgeoff/impz/commit/1c3783a25076c7132c98c619d135b875081ef754))

## [3.0.0](https://github.com/zgeoff/impz/compare/v2.11.0...v3.0.0) (2026-10-23)

### ⚠ BREAKING CHANGES

- **daemon:** IMP_BUILD_ISOLATION is gone. impd ignores a leftover IMP_BUILD_ISOLATION=host and
  builds in builder imps; an image that only the host's Docker holds no longer adds.

### Features

- **daemon:** build images only in builder imps ([#647](https://github.com/zgeoff/impz/issues/647))
  ([92438de](https://github.com/zgeoff/impz/commit/92438de8b5cc8d302a1ced98c5fe74a480fef278))

## [2.11.0](https://github.com/zgeoff/impz/compare/v2.10.6...v2.11.0) (2026-10-23)

### Features

- **host:** join a headscale tailnet with a tagged pre-auth key
  ([#636](https://github.com/zgeoff/impz/issues/636))
  ([02509f2](https://github.com/zgeoff/impz/commit/02509f257838d019356726b28dfdabad82eb427b))

### Performance Improvements

- **agent:** cache the agent binary before a boot template parks
  ([#626](https://github.com/zgeoff/impz/issues/626))
  ([ad24cdb](https://github.com/zgeoff/impz/commit/ad24cdb9320eb6f5c5eb885a41585df8bd278d3f))

## [2.10.6](https://github.com/zgeoff/impz/compare/v2.10.5...v2.10.6) (2026-10-23)

### Bug Fixes

- **api:** refuse a secret rule whose header overrides the method
  ([#649](https://github.com/zgeoff/impz/issues/649))
  ([d808882](https://github.com/zgeoff/impz/commit/d808882c1576a2f8cf25e7b6a36aa330f058ca82))

## [2.10.5](https://github.com/zgeoff/impz/compare/v2.10.4...v2.10.5) (2026-10-23)

### Bug Fixes

- **e2e:** keep the ssh-agent socket under the unix socket path limit
  ([#644](https://github.com/zgeoff/impz/issues/644))
  ([93ba146](https://github.com/zgeoff/impz/commit/93ba146781fb1419f30efc0ca588d4d3f3b58804))

## [2.10.4](https://github.com/zgeoff/impz/compare/v2.10.3...v2.10.4) (2026-10-23)

### Performance Improvements

- **daemon:** admit without a page walk while ram is far under budget
  ([#637](https://github.com/zgeoff/impz/issues/637))
  ([d38d41b](https://github.com/zgeoff/impz/commit/d38d41b32820c141580ef69d950fa7cd0ed1500f))

## [2.10.3](https://github.com/zgeoff/impz/compare/v2.10.2...v2.10.3) (2026-10-22)

### Bug Fixes

- **agent:** set a session's previous before its name frees
  ([#614](https://github.com/zgeoff/impz/issues/614))
  ([ec43c0c](https://github.com/zgeoff/impz/commit/ec43c0c423b48cd3ccf7a67d3a773cdc9ee4bbce))

## [2.10.2](https://github.com/zgeoff/impz/compare/v2.10.1...v2.10.2) (2026-10-21)

### Performance Improvements

- **agent:** cut the guest's steps after a boot template claim
  ([#593](https://github.com/zgeoff/impz/issues/593))
  ([2b72f87](https://github.com/zgeoff/impz/commit/2b72f87b11621d90ace9f72e8662afaf6d2799d4))

## [2.10.1](https://github.com/zgeoff/impz/compare/v2.10.0...v2.10.1) (2026-10-21)

### Bug Fixes

- **daemon:** log upstream stream cuts in the broker and docker proxy
  ([#591](https://github.com/zgeoff/impz/issues/591))
  ([05ead41](https://github.com/zgeoff/impz/commit/05ead411022098e59f10aaca76f00b1887506833))

## [2.10.0](https://github.com/zgeoff/impz/compare/v2.9.0...v2.10.0) (2026-10-21)

### Features

- **daemon:** evict unused images under storage pressure
  ([#582](https://github.com/zgeoff/impz/issues/582))
  ([1d015f9](https://github.com/zgeoff/impz/commit/1d015f904453d709f78647fe474016c1fc984a67))

## [2.9.0](https://github.com/zgeoff/impz/compare/v2.8.3...v2.9.0) (2026-10-21)

### Features

- **agent:** delegate the memory controller to each exec's cgroup
  ([#579](https://github.com/zgeoff/impz/issues/579))
  ([0510bab](https://github.com/zgeoff/impz/commit/0510bab6b1a14ac8ce8c08d349d225c0992f6145))

## [2.8.3](https://github.com/zgeoff/impz/compare/v2.8.2...v2.8.3) (2026-10-21)

### Bug Fixes

- **ci:** read zod 4.6 json schema forms in the breaking-change gate
  ([#573](https://github.com/zgeoff/impz/issues/573))
  ([93249da](https://github.com/zgeoff/impz/commit/93249da72a15f35c650c7f90b6e4c0e47d7b44fc))

## [2.8.2](https://github.com/zgeoff/impz/compare/v2.8.1...v2.8.2) (2026-10-20)

### Bug Fixes

- **deps:** update follow-redirects to fix advisories
  ([#562](https://github.com/zgeoff/impz/issues/562))
  ([183e39d](https://github.com/zgeoff/impz/commit/183e39d8d406264295fc0797892dae51644a7611))

## [2.8.1](https://github.com/zgeoff/impz/compare/v2.8.0...v2.8.1) (2026-10-19)

### Bug Fixes

- **daemon:** log a proxied stream that the imp closes through logtape
  ([#544](https://github.com/zgeoff/impz/issues/544))
  ([5db1ff5](https://github.com/zgeoff/impz/commit/5db1ff5f52cb6c3a95e86fe3dabaf386d71e290f))
- **daemon:** say a follow's imp sleeps after a step held it running
  ([#543](https://github.com/zgeoff/impz/issues/543))
  ([315caaf](https://github.com/zgeoff/impz/commit/315caaf74ed601c2f2966fbbe742cc73cbc694ea))

## [2.8.0](https://github.com/zgeoff/impz/compare/v2.7.0...v2.8.0) (2026-10-19)

### Features

- **agent:** time the guest's boot steps, skip a no-op grow
  ([#540](https://github.com/zgeoff/impz/issues/540))
  ([592da9e](https://github.com/zgeoff/impz/commit/592da9edf52d9fd31f4593b63f30e8091966cc7c))

## [2.7.0](https://github.com/zgeoff/impz/compare/v2.6.0...v2.7.0) (2026-10-19)

### Features

- **client:** take an abort signal in the server version check
  ([#537](https://github.com/zgeoff/impz/issues/537))
  ([0fc3621](https://github.com/zgeoff/impz/commit/0fc36217b0245f7a428ff3b463777184649abf31))

## [2.6.0](https://github.com/zgeoff/impz/compare/v2.5.5...v2.6.0) (2026-10-19)

### Features

- **api:** declare the guest scratch folder in system.info
  ([#534](https://github.com/zgeoff/impz/issues/534))
  ([3600483](https://github.com/zgeoff/impz/commit/360048324346352369e0a35f4d167a793c4aa82c))

## [2.5.5](https://github.com/zgeoff/impz/compare/v2.5.4...v2.5.5) (2026-10-19)

### Bug Fixes

- **daemon:** refuse a move mark change the transition table lacks
  ([#519](https://github.com/zgeoff/impz/issues/519))
  ([49ebd4f](https://github.com/zgeoff/impz/commit/49ebd4fb16cbb1b182849fd5e0134d18cc4d2b27))

## [2.5.4](https://github.com/zgeoff/impz/compare/v2.5.3...v2.5.4) (2026-10-18)

### Bug Fixes

- **geo-1287:** name no 1Password vault in scripts or docs
  ([#512](https://github.com/zgeoff/impz/issues/512))
  ([31642fe](https://github.com/zgeoff/impz/commit/31642fe535c257e1b5e41c68d0001004cc068789))

## [2.5.3](https://github.com/zgeoff/impz/compare/v2.5.2...v2.5.3) (2026-10-18)

### Bug Fixes

- **deps:** update module golang.org/x/term to v0.47.0
  ([#513](https://github.com/zgeoff/impz/issues/513))
  ([ed978e1](https://github.com/zgeoff/impz/commit/ed978e1910897d38f265325c9eba726ae761605e))
- **geo-1269:** keep the broker audit row of a request past its imp
  ([#501](https://github.com/zgeoff/impz/issues/501))
  ([b941a79](https://github.com/zgeoff/impz/commit/b941a79bfdc083f7cde1413535a044b1c789deda))

## [2.5.2](https://github.com/zgeoff/impz/compare/v2.5.1...v2.5.2) (2026-10-18)

### Bug Fixes

- **deps:** update module github.com/moby/buildkit to v0.34.0
  ([#504](https://github.com/zgeoff/impz/issues/504))
  ([4028170](https://github.com/zgeoff/impz/commit/4028170668d978fec5aeb904b08a317077a3cb49))
- **deps:** update module golang.org/x/sys to v0.49.0
  ([#505](https://github.com/zgeoff/impz/issues/505))
  ([063f81e](https://github.com/zgeoff/impz/commit/063f81e1d02e5d4b49b81ea34db04cc3127ce497))

## [2.5.1](https://github.com/zgeoff/impz/compare/v2.5.0...v2.5.1) (2026-10-18)

### Performance Improvements

- **daemon:** sleep a woken imp with a diff snapshot
  ([#495](https://github.com/zgeoff/impz/issues/495))
  ([53579f1](https://github.com/zgeoff/impz/commit/53579f1c79618e86d075215f14f9a4736d64a6a3))

## [2.5.0](https://github.com/zgeoff/impz/compare/v2.4.1...v2.5.0) (2026-10-18)

### Features

- **geo-367:** give the client every impd wire protocol
  ([#469](https://github.com/zgeoff/impz/issues/469))
  ([0681219](https://github.com/zgeoff/impz/commit/068121940c93f6cebf3de54e9d906f15b107566e))
- **geo-367:** run the cli on gunshi ([#472](https://github.com/zgeoff/impz/issues/472))
  ([11cc460](https://github.com/zgeoff/impz/commit/11cc460a621e0e768b422409f564e565b08cde06))

## [2.4.1](https://github.com/zgeoff/impz/compare/v2.4.0...v2.4.1) (2026-10-17)

### Bug Fixes

- **deps:** update module github.com/moby/buildkit to v0.31.1 [security]
  ([#461](https://github.com/zgeoff/impz/issues/461))
  ([c7af091](https://github.com/zgeoff/impz/commit/c7af091ff1760c20e387327d299f1711605982da))

## [2.4.0](https://github.com/zgeoff/impz/compare/v2.3.0...v2.4.0) (2026-10-17)

### Features

- **geo-1060:** add better-auth's tables to impd's database
  ([#437](https://github.com/zgeoff/impz/issues/437))
  ([318c03d](https://github.com/zgeoff/impz/commit/318c03de24f5404925f91424da15a7fd5e0f3872))
- **geo-1060:** run the public mcp route's oauth on better-auth
  ([#438](https://github.com/zgeoff/impz/issues/438))
  ([94fc23d](https://github.com/zgeoff/impz/commit/94fc23d04703887e82213b8a3de6e05d2dcbfc02))

### Bug Fixes

- **geo-1213:** keep imp-host's env file in tmpfs, off the system disk
  ([#451](https://github.com/zgeoff/impz/issues/451))
  ([43afedb](https://github.com/zgeoff/impz/commit/43afedb737515aaf5ebd7a668ee13d2e606a459e))
- **geo-1220:** refresh an oauth secret when its granted host answers 401
  ([#450](https://github.com/zgeoff/impz/issues/450))
  ([8bf1d0e](https://github.com/zgeoff/impz/commit/8bf1d0e1770cef9b3ab8799d325427b22d2e5f18))

## [2.3.0](https://github.com/zgeoff/impz/compare/v2.2.1...v2.3.0) (2026-10-16)

### Features

- **geo-1062:** gate the cli's --json output as a contract
  ([#429](https://github.com/zgeoff/impz/issues/429))
  ([7056932](https://github.com/zgeoff/impz/commit/70569329761672185e312afa8e2191083668f88a))

## [2.2.1](https://github.com/zgeoff/impz/compare/v2.2.0...v2.2.1) (2026-10-16)

### Bug Fixes

- **geo-1150:** write only impz's formula to the homebrew tap
  ([#432](https://github.com/zgeoff/impz/issues/432))
  ([2d1c8e1](https://github.com/zgeoff/impz/commit/2d1c8e1d16f9663615962dd18030d6f966bf4dcb))

## [2.2.0](https://github.com/zgeoff/impz/compare/v2.1.0...v2.2.0) (2026-10-16)

### Features

- **geo-880:** let an exec drop cap_sys_admin from its process tree
  ([#427](https://github.com/zgeoff/impz/issues/427))
  ([73c1a6b](https://github.com/zgeoff/impz/commit/73c1a6b4e8d5ffea79d830a95df12f7de9345fff))

## [2.1.0](https://github.com/zgeoff/impz/compare/v2.0.8...v2.1.0) (2026-10-16)

### Features

- **geo-1059:** enforce impd's zfs module requirement
  ([#424](https://github.com/zgeoff/impz/issues/424))
  ([93e4acb](https://github.com/zgeoff/impz/commit/93e4acb13eef83d09fcc9843cb93c1341e39c74a))

## [2.0.8](https://github.com/zgeoff/impz/compare/v2.0.7...v2.0.8) (2026-10-16)

### Bug Fixes

- **geo-1036:** give the feed, wake and state writes one owner each
  ([#416](https://github.com/zgeoff/impz/issues/416))
  ([ed09426](https://github.com/zgeoff/impz/commit/ed09426cd440097af5ba387cac03fbb099fb08c2))
- **geo-889:** hold only the vm whose thread a kernel oops killed
  ([#412](https://github.com/zgeoff/impz/issues/412))
  ([e641930](https://github.com/zgeoff/impz/commit/e6419300a9310d4f42d2c0d23f583aae58cf0155))

## [2.0.7](https://github.com/zgeoff/impz/compare/v2.0.6...v2.0.7) (2026-10-16)

### Bug Fixes

- **geo-988:** check the lifecycle table and moves at every state lock
  ([#414](https://github.com/zgeoff/impz/issues/414))
  ([dff578f](https://github.com/zgeoff/impz/commit/dff578f82a0d46f389de1082ce0a6f5f864abd8d))

## [2.0.6](https://github.com/zgeoff/impz/compare/v2.0.5...v2.0.6) (2026-10-16)

### Bug Fixes

- **geo-990:** give every long-silent call a keepalive or a deadline
  ([#410](https://github.com/zgeoff/impz/issues/410))
  ([5e99b5c](https://github.com/zgeoff/impz/commit/5e99b5cef56a3aeaf4963ecf8ac943405ecea325))

## [2.0.5](https://github.com/zgeoff/impz/compare/v2.0.4...v2.0.5) (2026-10-16)

### Bug Fixes

- **geo-1027:** read saved hosts when the old token file cannot move
  ([#408](https://github.com/zgeoff/impz/issues/408))
  ([d1264df](https://github.com/zgeoff/impz/commit/d1264df442ae1323f2bd93583d7144fb317c4253))

## [2.0.4](https://github.com/zgeoff/impz/compare/v2.0.3...v2.0.4) (2026-10-16)

### Bug Fixes

- **geo-1061:** point dev and e2e scripts at impz's imp-e2e vault
  ([#407](https://github.com/zgeoff/impz/issues/407))
  ([4b1831e](https://github.com/zgeoff/impz/commit/4b1831e5489b8c984559cda5fad0a1076e292bbd))

## [2.0.3](https://github.com/zgeoff/impz/compare/v2.0.2...v2.0.3) (2026-10-15)

### Bug Fixes

- **geo-992:** point code citations at the split docs and check them
  ([#404](https://github.com/zgeoff/impz/issues/404))
  ([021349d](https://github.com/zgeoff/impz/commit/021349d5fc36d26875ae19e04e3b6cf309f5c032))

## [2.0.2](https://github.com/zgeoff/impz/compare/v2.0.1...v2.0.2) (2026-10-15)

### Bug Fixes

- **geo-979:** drop method-override headers on a filtered grant
  ([#402](https://github.com/zgeoff/impz/issues/402))
  ([0dac0aa](https://github.com/zgeoff/impz/commit/0dac0aa4f04763f0adb719538ee27da89406d06d))

## [2.0.1](https://github.com/zgeoff/impz/compare/v2.0.0...v2.0.1) (2026-10-15)

### Bug Fixes

- **geo-942:** keep the impz rename from stranding a config or breaking an install
  ([#401](https://github.com/zgeoff/impz/issues/401))
  ([af73a97](https://github.com/zgeoff/impz/commit/af73a970bf15251a671f482ff96a7fe2808f44ec))

## [2.0.0](https://github.com/zgeoff/impz/compare/v1.6.0...v2.0.0) (2026-10-15)

### ⚠ BREAKING CHANGES

- **geo-480:** the CLI is impz, not imp.

### Features

- **geo-480:** rename the cli, packages and release assets to impz
  ([#397](https://github.com/zgeoff/impz/issues/397))
  ([df985e2](https://github.com/zgeoff/impz/commit/df985e29d3b875f57fc55299bbf9ffcf62915ebb))

## [1.6.0](https://github.com/zgeoff/imp/compare/v1.5.1...v1.6.0) (2026-10-15)

### Features

- **geo-204:** stream image build progress and step output
  ([#389](https://github.com/zgeoff/imp/issues/389))
  ([68259c3](https://github.com/zgeoff/imp/commit/68259c36a787322f692264b65c56e3b8aae07490))

## [1.5.1](https://github.com/zgeoff/imp/compare/v1.5.0...v1.5.1) (2026-10-15)

### Bug Fixes

- **geo-900:** push a wide directory's subdirectories one at a time
  ([#385](https://github.com/zgeoff/imp/issues/385))
  ([9bd8770](https://github.com/zgeoff/imp/commit/9bd877066d750be85fb86f03920b485d41a86f71))
- **geo-908:** clear a kernel oops hold that an earlier boot recorded
  ([#388](https://github.com/zgeoff/imp/issues/388))
  ([c97136e](https://github.com/zgeoff/imp/commit/c97136ea39bd5e81b37802ece016948edfdbd075))

## [1.5.0](https://github.com/zgeoff/imp/compare/v1.4.4...v1.5.0) (2026-10-15)

### Features

- **geo-862:** warn when the zfs module has the zfs_uiomove bug
  ([#384](https://github.com/zgeoff/imp/issues/384))
  ([a45d299](https://github.com/zgeoff/imp/commit/a45d2993e5dcd3cbd814939f17654375b6ca8b28))

### Bug Fixes

- **geo-899:** keep kernel oops holds when the taint flag is unreadable
  ([#383](https://github.com/zgeoff/imp/issues/383))
  ([d9d5957](https://github.com/zgeoff/imp/commit/d9d595728604a9a192fa4cd8282b21d89631535d))

## [1.4.4](https://github.com/zgeoff/imp/compare/v1.4.3...v1.4.4) (2026-10-14)

### Bug Fixes

- **geo-460:** wait for a killed vm that is still exiting
  ([#380](https://github.com/zgeoff/imp/issues/380))
  ([de5abf4](https://github.com/zgeoff/imp/commit/de5abf470021041166172afff276c6922f03af11))

## [1.4.3](https://github.com/zgeoff/imp/compare/v1.4.2...v1.4.3) (2026-10-14)

### Bug Fixes

- **geo-457:** count a growing hold's written bytes once
  ([#375](https://github.com/zgeoff/imp/issues/375))
  ([81a035b](https://github.com/zgeoff/imp/commit/81a035b3face359d26e6bdd15c52c81f7247062c))
- **geo-863:** hold an imp a kernel oops killed until a reboot
  ([#374](https://github.com/zgeoff/imp/issues/374))
  ([ec2c03d](https://github.com/zgeoff/imp/commit/ec2c03df7cb3edc3298e27932f3de7d17422fa46))

## [1.4.2](https://github.com/zgeoff/imp/compare/v1.4.1...v1.4.2) (2026-10-14)

### Bug Fixes

- **geo-455:** show the upgrade hint for an impd without the stream
  ([#376](https://github.com/zgeoff/imp/issues/376))
  ([ec54752](https://github.com/zgeoff/imp/commit/ec5475296e9a4fda742a95c0c576f37bd7a33de1))

## [1.4.1](https://github.com/zgeoff/imp/compare/v1.4.0...v1.4.1) (2026-10-14)

### Bug Fixes

- **geo-456:** count a pool as using the image only on an equal vdev path
  ([#371](https://github.com/zgeoff/imp/issues/371))
  ([16777fc](https://github.com/zgeoff/imp/commit/16777fc3d8f79e0bb383eaa4072d0f45901b5ab6))
- **geo-458:** log a refused resolver reply to a guest that went
  ([#372](https://github.com/zgeoff/imp/issues/372))
  ([b432e13](https://github.com/zgeoff/imp/commit/b432e138e6c498bfa90a6f5785ebf643dd0c449f))

## [1.4.0](https://github.com/zgeoff/imp/compare/v1.3.0...v1.4.0) (2026-10-14)

### Features

- **geo-179:** give impd read-only files in the guest
  ([#369](https://github.com/zgeoff/imp/issues/369))
  ([89b194c](https://github.com/zgeoff/imp/commit/89b194c3f7de63efc4415e2cd614f1a655d590dd))

## [1.3.0](https://github.com/zgeoff/imp/compare/v1.2.0...v1.3.0) (2026-10-14)

### Features

- **geo-283:** limit a grant to given methods and paths
  ([#364](https://github.com/zgeoff/imp/issues/364))
  ([df41eaf](https://github.com/zgeoff/imp/commit/df41eaf659bfdd945dae4c738fdb6ed5d06e2565))

### Bug Fixes

- **geo-832:** keep a pool that a kernel oops in zfs holds
  ([#367](https://github.com/zgeoff/imp/issues/367))
  ([b3dbfa7](https://github.com/zgeoff/imp/commit/b3dbfa787d9a62b806c13a6980a133de8f36792f))
- **geo-846:** encode a warm move's snapshot record as meta.json does
  ([#368](https://github.com/zgeoff/imp/issues/368))
  ([831f40f](https://github.com/zgeoff/imp/commit/831f40f9fc6bfbcf24a903c866352205e8bd64d1))

## [1.2.0](https://github.com/zgeoff/imp/compare/v1.1.0...v1.2.0) (2026-10-14)

### Features

- **geo-286:** audit the requests the broker refuses
  ([#360](https://github.com/zgeoff/imp/issues/360))
  ([e22db93](https://github.com/zgeoff/imp/commit/e22db93242332b22e696367ba4706a7b5c1fa76c))

## [1.1.0](https://github.com/zgeoff/imp/compare/v1.0.4...v1.1.0) (2026-10-14)

### Features

- **geo-498:** let a scoped token add its own pinned images
  ([#358](https://github.com/zgeoff/imp/issues/358))
  ([cfe2c3f](https://github.com/zgeoff/imp/commit/cfe2c3f306c21772f7e3e79b78e26b88650bcbaf))

## [1.0.4](https://github.com/zgeoff/imp/compare/v1.0.3...v1.0.4) (2026-10-13)

### Bug Fixes

- **geo-809:** intersect an intersection's enums in the break check
  ([#351](https://github.com/zgeoff/imp/issues/351))
  ([d11743e](https://github.com/zgeoff/imp/commit/d11743e9408c05e86ca5592ec5a6beafbe14e6f2))

## [1.0.3](https://github.com/zgeoff/imp/compare/v1.0.2...v1.0.3) (2026-10-13)

### Bug Fixes

- **geo-757:** combine an intersection's constraints in the break check
  ([#344](https://github.com/zgeoff/imp/issues/344))
  ([eabbbc3](https://github.com/zgeoff/imp/commit/eabbbc33ec96e6825f30eee0623e3955aa0b4f5e))

## [1.0.2](https://github.com/zgeoff/imp/compare/v1.0.1...v1.0.2) (2026-10-13)

### Bug Fixes

- **geo-743:** stop memory control leaking grows or missing reclaims
  ([#337](https://github.com/zgeoff/imp/issues/337))
  ([92341f0](https://github.com/zgeoff/imp/commit/92341f05d6b580587acaef2d49b54547f06c6274))

## [1.0.1](https://github.com/zgeoff/imp/compare/v1.0.0...v1.0.1) (2026-10-13)

### Bug Fixes

- **geo-729:** grow a guest once per need ([#333](https://github.com/zgeoff/imp/issues/333))
  ([59a5398](https://github.com/zgeoff/imp/commit/59a5398abe60fa3cebeb1d0d3430a94f0d02686d))

## [1.0.0](https://github.com/zgeoff/imp/compare/v0.42.0...v1.0.0) (2026-10-12)

### Miscellaneous Chores

- release 1.0.0 ([#331](https://github.com/zgeoff/imp/issues/331))
  ([a7f7cb2](https://github.com/zgeoff/imp/commit/a7f7cb2b4a53b9f393a879dfbfe597c471ca3cdb))

## [0.42.0](https://github.com/zgeoff/imp/compare/v0.41.0...v0.42.0) (2026-10-12)

### Features

- **geo-630:** back up impd's database to restore tokens and secrets
  ([#328](https://github.com/zgeoff/imp/issues/328))
  ([2a11f22](https://github.com/zgeoff/imp/commit/2a11f228bbc03a9c28738e4d28fd6423a75af0c5))

## [0.41.0](https://github.com/zgeoff/imp/compare/v0.40.4...v0.41.0) (2026-10-12)

### Features

- **geo-534:** leave an imp created with backup off out of every backup
  ([#327](https://github.com/zgeoff/imp/issues/327))
  ([416a8cc](https://github.com/zgeoff/imp/commit/416a8ccaae89f660031acdbfb0e174d3890adbca))

### Bug Fixes

- **geo-477:** bind the snapshot's own drive into a jailed wake
  ([#325](https://github.com/zgeoff/imp/issues/325))
  ([dc76759](https://github.com/zgeoff/imp/commit/dc76759a64f90c05f279f8b616142f08196a71df))

## [0.40.4](https://github.com/zgeoff/imp/compare/v0.40.3...v0.40.4) (2026-10-08)

### Bug Fixes

- **geo-135:** report a refused resolver reply instead of ending impd
  ([#274](https://github.com/zgeoff/imp/issues/274))
  ([afc2a45](https://github.com/zgeoff/imp/commit/afc2a45563f2288d56204aa07f246b71e22c7270))

## [0.40.3](https://github.com/zgeoff/imp/compare/v0.40.2...v0.40.3) (2026-10-08)

### Bug Fixes

- **geo-135:** assert the exact path the zfs host test passes to sudo
  ([#269](https://github.com/zgeoff/imp/issues/269))
  ([9f192ca](https://github.com/zgeoff/imp/commit/9f192ca9bc19e01cf2f45b8bde31b8d13eb66337))

## [0.40.2](https://github.com/zgeoff/imp/compare/v0.40.1...v0.40.2) (2026-10-08)

### Bug Fixes

- **geo-135:** wait for the session-log tap instead of sleeping
  ([#256](https://github.com/zgeoff/imp/issues/256))
  ([45095e5](https://github.com/zgeoff/imp/commit/45095e5874ed6df368d805a6988f5821ad5c49bf))

## [0.40.1](https://github.com/zgeoff/imp/compare/v0.40.0...v0.40.1) (2026-10-07)

### Bug Fixes

- **geo-135:** wait for the leader's trap before sending sigusr1
  ([#245](https://github.com/zgeoff/imp/issues/245))
  ([3aa85bb](https://github.com/zgeoff/imp/commit/3aa85bb4b0e00bcce1233092077bee28ed9723a2))

## [0.40.0](https://github.com/zgeoff/imp/compare/v0.39.0...v0.40.0) (2026-10-07)

### Features

- **broker:** send a custom secret's requests to a set upstream
  ([#236](https://github.com/zgeoff/imp/issues/236))
  ([a16a6ff](https://github.com/zgeoff/imp/commit/a16a6ffc19f5c7e8f3b08f3f54d9fe8f0e0ef978))

## [0.39.0](https://github.com/zgeoff/imp/compare/v0.38.1...v0.39.0) (2026-10-07)

### Features

- **broker:** add a refreshing oauth secret kind ([#235](https://github.com/zgeoff/imp/issues/235))
  ([f625b1a](https://github.com/zgeoff/imp/commit/f625b1a6ffd10f5e1c023a8cb40555119788399a))

## [0.38.1](https://github.com/zgeoff/imp/compare/v0.38.0...v0.38.1) (2026-10-06)

### Bug Fixes

- **images:** leave no work directory when docker create fails
  ([#227](https://github.com/zgeoff/imp/issues/227))
  ([9353e10](https://github.com/zgeoff/imp/commit/9353e10776cf6283d2b2f05f851caf91060799dd))

## [0.38.0](https://github.com/zgeoff/imp/compare/v0.37.0...v0.38.0) (2026-10-06)

### ⚠ BREAKING CHANGES

- **images:** releases no longer publish ghcr.io/zgeoff/imp-coder, and the repo no longer has
  images/dev. Published imp-coder tags stay on GHCR.

### Features

- **images:** publish imp-base as the only image ([#226](https://github.com/zgeoff/imp/issues/226))
  ([461ff88](https://github.com/zgeoff/imp/commit/461ff882840e88b9e6d9fbbc6032118f5d8840e1))

## [0.37.0](https://github.com/zgeoff/imp/compare/v0.36.0...v0.37.0) (2026-10-06)

No new breaking change. The minor bump comes from #198's breaking-change note, which this release's
commit repeated; that change shipped in
[0.36.0](https://github.com/zgeoff/imp/releases/tag/v0.36.0).

### Bug Fixes

- **images:** drop a build's rootfs when its row fails or is cancelled
  ([#203](https://github.com/zgeoff/imp/issues/203))
  ([3bddbac](https://github.com/zgeoff/imp/commit/3bddbacb2afd2f5623947452cb977aa2eec60e6b))

## [0.36.0](https://github.com/zgeoff/imp/compare/v0.35.0...v0.36.0) (2026-10-06)

### ⚠ BREAKING CHANGES

- **images:** under the default IMP_BUILD_ISOLATION=imp, imp image add pulls in a builder imp from a
  public registry, so an image that only the host's Docker engine has (such as one from a plain
  docker build) no longer adds; build it with imp image build, or set IMP_BUILD_ISOLATION=host for
  this release. Private registries do not pull in a builder.

### Features

- **images:** pull added images in a disposable builder imp
  ([#198](https://github.com/zgeoff/imp/issues/198))
  ([ca6dc4d](https://github.com/zgeoff/imp/commit/ca6dc4d55fb2028433e8bc668a4ebc5cbf9e3662))

### Bug Fixes

- **images:** time out the builder image pull, and let callers leave it
  ([#201](https://github.com/zgeoff/imp/issues/201))
  ([c8f7504](https://github.com/zgeoff/imp/commit/c8f7504c80f346b84a220eb3d14389434ca20f7f))

## [0.35.0](https://github.com/zgeoff/imp/compare/v0.34.0...v0.35.0) (2026-10-06)

### Features

- **egress:** a public egress policy that reaches the internet only
  ([#180](https://github.com/zgeoff/imp/issues/180))
  ([9a5b63b](https://github.com/zgeoff/imp/commit/9a5b63b65a8ad2abe2be6fc21f06aba270141c10))
- **images:** build images in a disposable builder imp
  ([#194](https://github.com/zgeoff/imp/issues/194))
  ([b29b883](https://github.com/zgeoff/imp/commit/b29b8832c4b6274f3749d4af47de24ecfe435b92))

## [0.34.0](https://github.com/zgeoff/imp/compare/v0.33.0...v0.34.0) (2026-10-06)

### Features

- **tokens:** change a token's grantable list without a new secret
  ([#221](https://github.com/zgeoff/imp/issues/221))
  ([da3b8a0](https://github.com/zgeoff/imp/commit/da3b8a001bb91f824365ba190cf197956165b72e))

## [0.33.0](https://github.com/zgeoff/imp/compare/v0.32.2...v0.33.0) (2026-10-06)

### Features

- **images:** add gh to the coder image ([#218](https://github.com/zgeoff/imp/issues/218))
  ([3f3a053](https://github.com/zgeoff/imp/commit/3f3a053f9603b13e3b4afc433fd257b6bdfcecd0))

### Bug Fixes

- **deps:** pin source-map-js 1.2.2 past its advisory
  ([#219](https://github.com/zgeoff/imp/issues/219))
  ([1c6e7ad](https://github.com/zgeoff/imp/commit/1c6e7ad9014776b534893d0e906d4e763ae847de))

## [0.32.2](https://github.com/zgeoff/imp/compare/v0.32.1...v0.32.2) (2026-10-04)

### Bug Fixes

- **client:** send large stdin in small frames, and keep a fast command's exit
  ([#216](https://github.com/zgeoff/imp/issues/216))
  ([ed5e36a](https://github.com/zgeoff/imp/commit/ed5e36a3dadccd11930fc7fa131e6e840c3ebb54))

## [0.32.1](https://github.com/zgeoff/imp/compare/v0.32.0...v0.32.1) (2026-10-04)

### Bug Fixes

- **images:** let a build stay silent past 360 s on the way to the engine
  ([#213](https://github.com/zgeoff/imp/issues/213))
  ([935b064](https://github.com/zgeoff/imp/commit/935b064371011eb9b74175fc876d24e762f9085f))

## [0.32.0](https://github.com/zgeoff/imp/compare/v0.31.0...v0.32.0) (2026-10-04)

### Features

- **sessions:** opt-in durable output logs, kept on the host
  ([#178](https://github.com/zgeoff/imp/issues/178))
  ([724ffa2](https://github.com/zgeoff/imp/commit/724ffa230bf2d6d215a33342b93661980942bcee))

### Bug Fixes

- **daemon:** keep stale session log work off a re-created imp's logs
  ([#197](https://github.com/zgeoff/imp/issues/197))
  ([36edfa8](https://github.com/zgeoff/imp/commit/36edfa8ee28bf976c71f8d8b0e18a2ff21dc54aa))

## [0.31.0](https://github.com/zgeoff/imp/compare/v0.30.0...v0.31.0) (2026-10-04)

### Features

- **mcp:** an OAuth sign-in for a default-off public /mcp route
  ([#190](https://github.com/zgeoff/imp/issues/190))
  ([4b92ed3](https://github.com/zgeoff/imp/commit/4b92ed3cd8053b3f63b04b62162b3ab783e13120))

## [0.30.0](https://github.com/zgeoff/imp/compare/v0.29.1...v0.30.0) (2026-10-04)

### Features

- **images:** publish imp-coder, a small image for running a coding agent
  ([#176](https://github.com/zgeoff/imp/issues/176))
  ([f7bfd1b](https://github.com/zgeoff/imp/commit/f7bfd1b47defa7f5fa5b3ddcde951049ee27b89b))
- **ops:** copy the database safely while impd runs, and document a restore
  ([#184](https://github.com/zgeoff/imp/issues/184))
  ([e29ea05](https://github.com/zgeoff/imp/commit/e29ea05de8250a02b958140b1183082910ee026c))

### Bug Fixes

- **agent:** keep reading host frames after an exec's session ends
  ([#187](https://github.com/zgeoff/imp/issues/187))
  ([282a085](https://github.com/zgeoff/imp/commit/282a085f861bf8840150e49572ad9a7effa36810))
- **egress:** keep impd up when a resolver socket gets a refusal
  ([#193](https://github.com/zgeoff/imp/issues/193))
  ([f516cc0](https://github.com/zgeoff/imp/commit/f516cc00252f6944641d578ebf183078b54b5636))
- **https:** warn when the public ip is not an internet address
  ([#192](https://github.com/zgeoff/imp/issues/192))
  ([f344390](https://github.com/zgeoff/imp/commit/f3443907363b59e21753532ba0db1499310ea8f2))
- **images:** a docker proxy refusal reaches the client as BAD_REQUEST
  ([#179](https://github.com/zgeoff/imp/issues/179))
  ([0f080a2](https://github.com/zgeoff/imp/commit/0f080a2db45e6579e854cacc588cf878eef554da))
- **images:** stream build events so a long build outlives the fetch
  ([#174](https://github.com/zgeoff/imp/issues/174))
  ([73de198](https://github.com/zgeoff/imp/commit/73de19871a4e6bfe198859a91ed15c80424daff0)), closes
  [#162](https://github.com/zgeoff/imp/issues/162)
- **images:** stream images.add and on-host builds past fetch timeouts
  ([#181](https://github.com/zgeoff/imp/issues/181))
  ([f1b42a8](https://github.com/zgeoff/imp/commit/f1b42a8f1b5d6ddf83ccd5a38ae1f93ad140f527))
- **security:** a scoped token's fork copies only the grants it could make
  ([#172](https://github.com/zgeoff/imp/issues/172))
  ([eef2ec8](https://github.com/zgeoff/imp/commit/eef2ec8dd50580820650e7aecce6927758c7c069))
- **storage:** count disk usage after stops, sleeps and resizes
  ([#166](https://github.com/zgeoff/imp/issues/166))
  ([dce9a74](https://github.com/zgeoff/imp/commit/dce9a742c27836c22e90075b2e0577f41f838be8))
- **storage:** count disk usage when a move lands ([#183](https://github.com/zgeoff/imp/issues/183))
  ([3223f05](https://github.com/zgeoff/imp/commit/3223f0528949c479712a85ed5c3147b5e165d29d))

## [0.29.1](https://github.com/zgeoff/imp/compare/v0.29.0...v0.29.1) (2026-10-04)

### Bug Fixes

- **images:** write image.json without following links in the image
  ([#196](https://github.com/zgeoff/imp/issues/196))
  ([3d4541a](https://github.com/zgeoff/imp/commit/3d4541a1a25b5d1238050bfb5b9efc7c172ea884))

## [0.29.0](https://github.com/zgeoff/imp/compare/v0.28.1...v0.29.0) (2026-10-03)

### ⚠ BREAKING CHANGES

- **images:** imp image build refuses a Dockerfile with a variable ($) in FROM, such as FROM
  ${BASE}; write the base image literally.

### Features

- **images:** build with BuildKit through the socket proxy, bound to inspected images
  ([#163](https://github.com/zgeoff/imp/issues/163))
  ([51df459](https://github.com/zgeoff/imp/commit/51df459d63b85426e419294b3410fe10a3bf7c64))

## [0.28.1](https://github.com/zgeoff/imp/compare/v0.28.0...v0.28.1) (2026-10-03)

### Bug Fixes

- **images:** build dev and hello on the published base by digest
  ([#160](https://github.com/zgeoff/imp/issues/160))
  ([e73c42b](https://github.com/zgeoff/imp/commit/e73c42b54965255d53d882f40bb2650a8484613c))

## [0.28.0](https://github.com/zgeoff/imp/compare/v0.27.0...v0.28.0) (2026-10-03)

### Features

- **release:** publish the imp base image to ghcr ([#158](https://github.com/zgeoff/imp/issues/158))
  ([4b3f4fc](https://github.com/zgeoff/imp/commit/4b3f4fc940b95b043da3efded10d3c5fec54a29d))

## [0.27.0](https://github.com/zgeoff/imp/compare/v0.26.2...v0.27.0) (2026-10-03)

### Features

- **security:** let scoped tokens manage selected secret grants
  ([#154](https://github.com/zgeoff/imp/issues/154))
  ([9145ae6](https://github.com/zgeoff/imp/commit/9145ae68e1afc2cb4a4f6775e50466cce4e06ae1))

### Bug Fixes

- **deploy:** run the image of the deploy files' own release
  ([#153](https://github.com/zgeoff/imp/issues/153))
  ([a84a70c](https://github.com/zgeoff/imp/commit/a84a70cf4147ad2e1d76ccbd1c17780d663f09d5))

## [0.26.2](https://github.com/zgeoff/imp/compare/v0.26.1...v0.26.2) (2026-10-03)

### Bug Fixes

- **docker-proxy:** refuse a build body that is not a tar context
  ([#150](https://github.com/zgeoff/imp/issues/150))
  ([3323f96](https://github.com/zgeoff/imp/commit/3323f968dd4f2d2de6e537d83f9f5a47e44490af))
- **images:** keep file capabilities in an image ([#152](https://github.com/zgeoff/imp/issues/152))
  ([4afacf9](https://github.com/zgeoff/imp/commit/4afacf9a83fe46668b890d4fa5bfdf2c497055fa))
- **templates:** wait for the disk clone before a jailed restore
  ([#151](https://github.com/zgeoff/imp/issues/151))
  ([6ead887](https://github.com/zgeoff/imp/commit/6ead8870e7c7af11b63036c61c73c811a1d0449d))

## [0.26.1](https://github.com/zgeoff/imp/compare/v0.26.0...v0.26.1) (2026-10-03)

### Bug Fixes

- **deploy:** default the nixos module's image to its own release
  ([#142](https://github.com/zgeoff/imp/issues/142))
  ([b90d094](https://github.com/zgeoff/imp/commit/b90d094649ca088ed55a4d5cdaa4586c26eab9ae))
- **dev:** give each worktree its own dev image tag
  ([#139](https://github.com/zgeoff/imp/issues/139))
  ([7f8cd32](https://github.com/zgeoff/imp/commit/7f8cd326bb8d7808cfe5a1b130bb7d17d4321da6))

## [0.26.0](https://github.com/zgeoff/imp/compare/v0.25.1...v0.26.0) (2026-10-03)

### Features

- **https:** read the dns api token from a file, and re-read it on use
  ([#136](https://github.com/zgeoff/imp/issues/136))
  ([4601047](https://github.com/zgeoff/imp/commit/46010472ee3ba26965d9ffef6d97bd84be92a6a1))

### Bug Fixes

- **moves:** respect leases when a move stops an imp, and carry them to the target
  ([#137](https://github.com/zgeoff/imp/issues/137))
  ([06ae2e9](https://github.com/zgeoff/imp/commit/06ae2e98fdfacb6f09353b75a6c035f2464a62f0))

## [0.25.1](https://github.com/zgeoff/imp/compare/v0.25.0...v0.25.1) (2026-10-03)

### Bug Fixes

- **dev:** replace a changed docker proxy on up and restart
  ([8d7723c](https://github.com/zgeoff/imp/commit/8d7723cb4441c55269ef5679d4a2eb6e996da5d9))

## [0.25.0](https://github.com/zgeoff/imp/compare/v0.24.0...v0.25.0) (2026-10-03)

### Features

- **daemon:** add imp-docker-proxy, a filtering docker socket proxy
  ([8aaad24](https://github.com/zgeoff/imp/commit/8aaad24bb895a926a1437eda8594b38d378bbb75))
- **deploy:** reach docker through imp-docker-proxy, not the host socket
  ([3b9a784](https://github.com/zgeoff/imp/commit/3b9a784e6d36e0cb82af42b780d2fd48386db169))

### Bug Fixes

- **daemon:** require a tag on a pull through the proxy
  ([b42698e](https://github.com/zgeoff/imp/commit/b42698e3a8d5eec2a2898db8933de80bac0681b2))
- **deploy:** check the image label before bootstrap writes anything
  ([2931f67](https://github.com/zgeoff/imp/commit/2931f67121795ff3b0a65c9609beed77562e007f))

## [0.24.0](https://github.com/zgeoff/imp/compare/v0.23.0...v0.24.0) (2026-10-03)

### Features

- **daemon:** report the work before a sleep's duration in the event
  ([0c3772e](https://github.com/zgeoff/imp/commit/0c3772e698abd9d57871633e9c9e87f3e7e54960))

## [0.23.0](https://github.com/zgeoff/imp/compare/v0.22.0...v0.23.0) (2026-10-03)

### Features

- **cli:** say in imp info when cgroup limits are off
  ([20e82ec](https://github.com/zgeoff/imp/commit/20e82ec4a2194716a9a0b670d21650662769982a)), closes
  [#75](https://github.com/zgeoff/imp/issues/75)
- **deploy:** install the image's unit on upgrade, refuse a rollback
  ([5dc5392](https://github.com/zgeoff/imp/commit/5dc5392b6e47fb967a0a096269aee024d08249da)), closes
  [#75](https://github.com/zgeoff/imp/issues/75)
- **host:** run imp-host without --privileged
  ([4d12944](https://github.com/zgeoff/imp/commit/4d12944f314751e30105f1d6448de1dceab5f42b)), closes
  [#75](https://github.com/zgeoff/imp/issues/75)

### Bug Fixes

- **deploy:** stop an upgrade whose unit cannot be installed
  ([12afa32](https://github.com/zgeoff/imp/commit/12afa32bb6fc37109bf99d94dfeb57d2cb2db487)), closes
  [#75](https://github.com/zgeoff/imp/issues/75) [#75](https://github.com/zgeoff/imp/issues/75)
- **host:** check reflink by a clone, not xfs_info
  ([623d453](https://github.com/zgeoff/imp/commit/623d4531ecd8ccca80c6d52d7648f23024586e73)), closes
  [#75](https://github.com/zgeoff/imp/issues/75)

## [0.22.0](https://github.com/zgeoff/imp/compare/v0.21.0...v0.22.0) (2026-10-03)

### Features

- **agent:** the inner container's limit follows an elastic guest
  ([9557826](https://github.com/zgeoff/imp/commit/955782689084bdc4ee6e2ad040f721b5d22ae85a))
- **daemon:** elastic guest memory with virtio-mem hot-plug
  ([3cd36b6](https://github.com/zgeoff/imp/commit/3cd36b675a0270afa25f17da089253d4608bd904))
- **daemon:** no grow for an imp whose agent predates elastic memory
  ([2829924](https://github.com/zgeoff/imp/commit/2829924fbfc1b7d3542a857e3bb4c60632880271))
- **daemon:** the memory.max of each vm follows its elastic guest
  ([f250253](https://github.com/zgeoff/imp/commit/f25025367f2fb989491e8b8676cb563acd18633e))
- **moves:** a moved imp keeps its max memory
  ([ba7962e](https://github.com/zgeoff/imp/commit/ba7962e69b291bd9c8aa2a3227af6bb46a0dfc3d))

### Bug Fixes

- **moves:** start an imp again when the target refuses its max memory
  ([2ae98e5](https://github.com/zgeoff/imp/commit/2ae98e5ef9b6783a0cfcd31521ac76a5bcb87bdf)), closes
  [#35](https://github.com/zgeoff/imp/issues/35)

## [0.21.0](https://github.com/zgeoff/imp/compare/v0.20.0...v0.21.0) (2026-10-02)

### Features

- **daemon:** let ksm merge guest memory when the host opts in
  ([2c488d0](https://github.com/zgeoff/imp/commit/2c488d04071c8b45bc151198d4c9fa9a0c554b77))
- **daemon:** log an adopted vm that keeps the ksm flag with ksm off
  ([4399bc6](https://github.com/zgeoff/imp/commit/4399bc6ea8feb33767dd7bc588ef2a086d415b35))
- **deploy:** add bootstrap --ksm for bare-metal hosts
  ([3ad5bdc](https://github.com/zgeoff/imp/commit/3ad5bdc916be51156fba1de1f39fb4b9ad631628))
- **deploy:** add bootstrap --no-ksm
  ([6162034](https://github.com/zgeoff/imp/commit/61620343e108201418905a325fa1cbf5713039f7))
- **host:** add ksm-exec to start firecracker mergeable
  ([e25bc7f](https://github.com/zgeoff/imp/commit/e25bc7ffa3e4ed5a0a0670f6a1617efc7c9cd7c6))

### Bug Fixes

- **daemon:** check a restore's split guest memory whole on 6.10-6.11
  ([60c9c17](https://github.com/zgeoff/imp/commit/60c9c179c22b3bb30a22850eddb53f9b11423d15))
- **daemon:** keep ksm headroom from the vms' own profit
  ([437a723](https://github.com/zgeoff/imp/commit/437a7230c277e5ed0214f04401e27f3b82a96780))
- **deploy:** unmerge ksm's pages on --no-ksm
  ([b32b440](https://github.com/zgeoff/imp/commit/b32b44001e344b83e99a5f15ea691fa3bcd20dfc))

## [0.20.0](https://github.com/zgeoff/imp/compare/v0.19.0...v0.20.0) (2026-10-02)

### Features

- **cli:** list the imps on every saved host with imp ls --all
  ([781b113](https://github.com/zgeoff/imp/commit/781b1134e2d9d292d3a3a2c950e86e572cf635b2))
- **cli:** place a new imp on the saved host with the most free ram
  ([75b9a58](https://github.com/zgeoff/imp/commit/75b9a58f615db30da3a544810969a59c02b41560))
- **cli:** show an imp's move mark in the note column
  ([b8030ae](https://github.com/zgeoff/imp/commit/b8030ae2dea3560a8898cf4237e70ec245844119))
- **cli:** show the create defaults and egress enforcement in imp info
  ([2753080](https://github.com/zgeoff/imp/commit/2753080514fc68d11b2295e1dffbf6f3720b074d))
- **cli:** show the sleeping imps' memory in imp info
  ([e116b2d](https://github.com/zgeoff/imp/commit/e116b2d5725be1a80c6d7eddd43c2d55c1fb7181))
- **daemon:** report sleeping memory, defaults and egress in system.info
  ([b2b4bf5](https://github.com/zgeoff/imp/commit/b2b4bf5dc8910d6d594214df79d5b418c44a91f0))

### Bug Fixes

- **cli:** abort a host's open requests when its call ends
  ([2129255](https://github.com/zgeoff/imp/commit/2129255e3b6855cdbce20dcc0951eb0c01e87324))
- **cli:** name the host after a placed create fails; keep ls --all hosts
  ([0cd24d9](https://github.com/zgeoff/imp/commit/0cd24d96fa601c2db8b353be05d197f5a2c1a239))

## [0.19.0](https://github.com/zgeoff/imp/compare/v0.18.0...v0.19.0) (2026-10-02)

### Features

- **daemon:** boot cold when the cpu changed since the sleep
  ([3a41dde](https://github.com/zgeoff/imp/commit/3a41ddec4956ecdda1f9bf030ba99c6c3839a49c))
- **daemon:** give each new tap a mac derived from its slot
  ([4164e20](https://github.com/zgeoff/imp/commit/4164e2007aaa2ef81865820d9387581b7941837e))
- **daemon:** let a move ticket keep a slot for the imp it brings
  ([24b6642](https://github.com/zgeoff/imp/commit/24b664206de141fb01efa831e95463c7630e076f))
- **daemon:** move a sleeping imp with its memory
  ([9f2646e](https://github.com/zgeoff/imp/commit/9f2646efd8f9352ad81f41bc2f2fbf0fde0bb78d))
- **e2e:** drive a second dev instance beside the run's own
  ([e504444](https://github.com/zgeoff/imp/commit/e50444433a77a6b7e97de94cc70786310cd65079))

### Bug Fixes

- **daemon:** carry an imp's cold boots in a move
  ([a643b8f](https://github.com/zgeoff/imp/commit/a643b8f2f992f8f412527568c89a93fa0020d5a0))
- **daemon:** check the cold boots a move carries
  ([241ea32](https://github.com/zgeoff/imp/commit/241ea32c75f664d7bf7d811fd3899b6c0ce2155d))
- **daemon:** close the warm move review's gaps
  ([a7a140c](https://github.com/zgeoff/imp/commit/a7a140ca7ea731d03832f7498aa55d3d32d27c54))
- **daemon:** fit boot templates to the cpu facts and slot macs
  ([60c17ff](https://github.com/zgeoff/imp/commit/60c17ff64e44050f835fa4949ff9155016d06025))
- **daemon:** free a refused stream's slot, keep moving imps off nets
  ([7b5d364](https://github.com/zgeoff/imp/commit/7b5d3644a2c85d8d5a838ace7e9bdcf5393fe29c))
- **daemon:** join a network under the imp's lock, after
  [#27](https://github.com/zgeoff/imp/issues/27)'s migration
  ([b5d4e37](https://github.com/zgeoff/imp/commit/b5d4e372e60ac0255ae3272fdfc9aab8560a1bef))
- **daemon:** keep move test settings from opening moves off the tailnet
  ([2c42220](https://github.com/zgeoff/imp/commit/2c42220038c02879aa9c6762838de11fbb4ca09b))
- **daemon:** key boot templates to the cpu they were made on
  ([97c40ee](https://github.com/zgeoff/imp/commit/97c40eee6a16cd1db220c5633530462396c29a27))
- **daemon:** refuse a warm move for an imp on a private network
  ([59fb2f5](https://github.com/zgeoff/imp/commit/59fb2f509014d573c69a9f379378f9cbc6333a6f))
- **daemon:** refuse a warm move from an imp whose tap is gone
  ([5b1c41e](https://github.com/zgeoff/imp/commit/5b1c41e5dbb542f742d91a901a1a5e224ec1f4ee))

## [0.18.0](https://github.com/zgeoff/imp/compare/v0.17.0...v0.18.0) (2026-10-02)

### Features

- **daemon:** jail boot template builds and restores
  ([4fe2847](https://github.com/zgeoff/imp/commit/4fe2847f8a6e22b4655523928aa215c428692451))
- **daemon:** run each vm under the firecracker jailer
  ([e87662d](https://github.com/zgeoff/imp/commit/e87662d1334e2db67069afd076c13a8f7cafdd53))

## [0.17.0](https://github.com/zgeoff/imp/compare/v0.16.0...v0.17.0) (2026-10-02)

### Features

- **agent:** output offsets, generations and resume for sessions
  ([c42c8c1](https://github.com/zgeoff/imp/commit/c42c8c1c7e892a9294a0a7314208f73748d87a25))
- **api:** session output offsets, resume and cold boots on /exec
  ([98f2a51](https://github.com/zgeoff/imp/commit/98f2a515e2012c996b5d8c3174859b3c18d077a8))
- **client:** resume sessions and type their errors
  ([fbfc8d0](https://github.com/zgeoff/imp/commit/fbfc8d003b7cf1734f549393c468f4ee32755334))
- **daemon:** carry session offsets, resume and cold-boot causes
  ([40bc10a](https://github.com/zgeoff/imp/commit/40bc10ae213547fc0bc501bf522c168d98205fd4))

## [0.16.0](https://github.com/zgeoff/imp/compare/v0.15.0...v0.16.0) (2026-10-02)

### Features

- **daemon:** move a stopped imp to another host
  ([1adc0f3](https://github.com/zgeoff/imp/commit/1adc0f37ce94a43a1fa0bfa82e60eea801ee5528))
- **daemon:** move imps from a zfs host
  ([88bb12b](https://github.com/zgeoff/imp/commit/88bb12b40a240b49cff5512374de14f8b5dee0fd))

### Bug Fixes

- **cli:** point at --abort when a failed send leaves the mark on
  ([ed8d7b1](https://github.com/zgeoff/imp/commit/ed8d7b1f9e09b8e189f367a5aa66d1f67915d66e))
- **daemon:** close the review's gaps in moves
  ([9888012](https://github.com/zgeoff/imp/commit/98880122087da131b9ed3ecdf5251731e51761f7))
- **daemon:** hash zfs move streams before recv can commit them
  ([70f6f69](https://github.com/zgeoff/imp/commit/70f6f69fff90aa192ecafb40c52106c5c8bd9e4d))
- **daemon:** hold a received move snapshot until setup destroys it
  ([4d8a04b](https://github.com/zgeoff/imp/commit/4d8a04b675aed8a11254149b02091cbefcd391c4)), closes
  [#40](https://github.com/zgeoff/imp/issues/40)
- **daemon:** keep template state and refuse public imps in moves
  ([579bec1](https://github.com/zgeoff/imp/commit/579bec156533979de73b02238cf4c94dcd112f64))

## [0.15.0](https://github.com/zgeoff/imp/compare/v0.14.0...v0.15.0) (2026-10-02)

### Features

- **api:** add the leases contract, the leased error and capacity data
  ([bb1aa0f](https://github.com/zgeoff/imp/commit/bb1aa0f5d2080d922ce5fa232e99e6892a4b87ef))
- **cli:** force imp sleep and imp stop past an imp's leases
  ([bfd4429](https://github.com/zgeoff/imp/commit/bfd44290840c0b2ac9351c8aebb4467fe6bd4d76))
- **daemon:** derive a lease principal for each caller
  ([11a3490](https://github.com/zgeoff/imp/commit/11a34903f94ae7d0c7502ea090237edfd313eea2))
- **daemon:** serve leases, refuse leased sleeps and name protected imps
  ([d1e475d](https://github.com/zgeoff/imp/commit/d1e475d7a673bd76a120a5de02e26bdd8bcb33bf))
- **daemon:** store each owner's leases in imp_leases
  ([31c5895](https://github.com/zgeoff/imp/commit/31c58958dda8917b53b185054f7c071cdc830463))

### Bug Fixes

- **daemon:** end forced leases after the sleep, and pass no-op sleeps
  ([e7fc0f9](https://github.com/zgeoff/imp/commit/e7fc0f99ebfd0d49f6d38e264c45e5f6e72c5078)), closes
  [#96](https://github.com/zgeoff/imp/issues/96)
- **daemon:** give a tagged node with no stable id no lease principal
  ([e5b6579](https://github.com/zgeoff/imp/commit/e5b657982268bc5da9a8813473c4da3a69f9970a))

## [0.14.0](https://github.com/zgeoff/imp/compare/v0.13.1...v0.14.0) (2026-10-02)

### Features

- **deploy:** add ipv6 and forward rules to the nixos module
  ([bea47d4](https://github.com/zgeoff/imp/commit/bea47d451284162f7deae4c268c5579afba0ad27)), closes
  [#84](https://github.com/zgeoff/imp/issues/84)
- **deploy:** run imp-host on an ipv6 docker network from bootstrap.sh
  ([1910f0f](https://github.com/zgeoff/imp/commit/1910f0f1b265d1813522dd8091abdb69a476bdf8)), closes
  [#84](https://github.com/zgeoff/imp/issues/84)

### Bug Fixes

- **deploy:** clear imp-host's start limit before a restart
  ([337138f](https://github.com/zgeoff/imp/commit/337138fa8d6c07bb6d9c21769d97745ef7e7552e)), closes
  [#84](https://github.com/zgeoff/imp/issues/84)
- **deploy:** import the pool by partuuid on virtio hosts
  ([977d3fc](https://github.com/zgeoff/imp/commit/977d3fcb59ad089c180e674da7b8c6692e6957b6))
- **deploy:** let auto stay off when a client owns router adverts
  ([d6e5817](https://github.com/zgeoff/imp/commit/d6e5817cf9a2feec6db03cc69c039fa608f0f701)), closes
  [#84](https://github.com/zgeoff/imp/issues/84)
- **deploy:** narrow the module's forward rules and check its ipv6 setup
  ([a65435a](https://github.com/zgeoff/imp/commit/a65435a91b050e244589c113aa17f713726847c5)), closes
  [#84](https://github.com/zgeoff/imp/issues/84)
- **storage:** keep checkpoints no row names, and log staging and reclaim
  ([9d75618](https://github.com/zgeoff/imp/commit/9d75618ad269d23a715bcf406ad7037f642ba5ea)), closes
  [#90](https://github.com/zgeoff/imp/issues/90)
- **storage:** keep disks and images the database does not name
  ([695e2f3](https://github.com/zgeoff/imp/commit/695e2f3fb78b2a12f7458c70c79cc4ba3e4dabf8)), closes
  [#90](https://github.com/zgeoff/imp/issues/90)
- **storage:** keep the memory snapshots and images no row names
  ([cb67df1](https://github.com/zgeoff/imp/commit/cb67df185230df2bf7c8c0e4e5e13b7efea99d1b)), closes
  [#90](https://github.com/zgeoff/imp/issues/90)
- **storage:** take an image's [@base](https://github.com/base) in staging, before its rename
  ([22ac88f](https://github.com/zgeoff/imp/commit/22ac88faca8f0321532990568c6dcfaaf9a7b3da)), closes
  [#90](https://github.com/zgeoff/imp/issues/90) [#90](https://github.com/zgeoff/imp/issues/90)

## [0.13.1](https://github.com/zgeoff/imp/compare/v0.13.0...v0.13.1) (2026-10-02)

### Bug Fixes

- **daemon:** drop an invalid event from the stream, not every stream
  ([eb817fb](https://github.com/zgeoff/imp/commit/eb817fb5a5b240b02a3af9b78b5a1dcca5681557))
- **daemon:** name a slept imp from the governor's pick
  ([f577f86](https://github.com/zgeoff/imp/commit/f577f86f9cea31845327a1e1ba4fb6510ceda073))

## [0.13.0](https://github.com/zgeoff/imp/compare/v0.12.0...v0.13.0) (2026-10-02)

### Features

- **cli:** imp net and imp new --net ([#31](https://github.com/zgeoff/imp/issues/31))
  ([6c4cde3](https://github.com/zgeoff/imp/commit/6c4cde3d5041388d4b0028a215db7a47c1c5b51e))
- **daemon:** backups carry an imp's networks; a fork joins none
  ([#31](https://github.com/zgeoff/imp/issues/31))
  ([bc69259](https://github.com/zgeoff/imp/commit/bc692590308af91efd03d50d25a4beec24a89693))
- **daemon:** firewall rules for imps on one network
  ([#31](https://github.com/zgeoff/imp/issues/31))
  ([a95dae2](https://github.com/zgeoff/imp/commit/a95dae22c61879ecf5967ea78b7f7df852fb9733))
- **daemon:** impd answers network names and never forwards them
  ([#31](https://github.com/zgeoff/imp/issues/31))
  ([239e3ad](https://github.com/zgeoff/imp/commit/239e3ad35d9266af838b7e7e0a0529a797533cf4))
- **daemon:** tables for networks and their members ([#31](https://github.com/zgeoff/imp/issues/31))
  ([6f140ae](https://github.com/zgeoff/imp/commit/6f140aee8bf2b005ba3ec3bc8d36668c5844f06a))
- **host:** accept marked traffic between imps on one network
  ([#31](https://github.com/zgeoff/imp/issues/31))
  ([d8145e7](https://github.com/zgeoff/imp/commit/d8145e769ae085ba0e049c388bbd3669ea42f794))
- networks api; a join or leave rebuilds the firewall
  ([#31](https://github.com/zgeoff/imp/issues/31))
  ([45c2e58](https://github.com/zgeoff/imp/commit/45c2e5808cbd3a7b2ce4dfd2725026cddf849685))
- trust warnings after imp policy and imp new --net ([#31](https://github.com/zgeoff/imp/issues/31))
  ([cab6d40](https://github.com/zgeoff/imp/commit/cab6d40e0d3125235d64417e5a75795e4a185144))

### Bug Fixes

- **daemon:** look again soon when a follow finds a running imp held
  ([d364b11](https://github.com/zgeoff/imp/commit/d364b110f59161272b34ec428cd63a39031e17a0))
- **daemon:** networks fail closed on a failed undo; join warns
  ([#31](https://github.com/zgeoff/imp/issues/31))
  ([2c9262e](https://github.com/zgeoff/imp/commit/2c9262ecbcb9e96fcd82b30f8564f1f17de525a4))
- **daemon:** retry a network undo; check forward on each apply
  ([#31](https://github.com/zgeoff/imp/issues/31))
  ([7570ca5](https://github.com/zgeoff/imp/commit/7570ca59d5dd8c7de4e2b8e0e871448e39b9ba9b))

## [0.12.0](https://github.com/zgeoff/imp/compare/v0.11.0...v0.12.0) (2026-10-02)

### Features

- a tool exec acks its stdout to bound the client's memory
  ([#24](https://github.com/zgeoff/imp/issues/24))
  ([b5e0fc8](https://github.com/zgeoff/imp/commit/b5e0fc85a9ae8577e97840d19c78ae5d26976642))
- **agent:** a cgroup per exec, so a stop kills escapees too
  ([9bbda74](https://github.com/zgeoff/imp/commit/9bbda74043617885c4fe760fd4bef137d986b573)), closes
  [#69](https://github.com/zgeoff/imp/issues/69)
- **agent:** detachable sessions with replay and mode tracking
  ([67fd3cf](https://github.com/zgeoff/imp/commit/67fd3cf68e004b7cdbc4609b25783823c09f78e0))
- **agent:** dial op and an sftp server for the ssh gateway
  ([d62d5d9](https://github.com/zgeoff/imp/commit/d62d5d9276b621cb634479f707d90c2cc3882a20))
- **agent:** give eth0 its ipv6 /128 and route via fe80::1
  ([#32](https://github.com/zgeoff/imp/issues/32))
  ([680d292](https://github.com/zgeoff/imp/commit/680d292387e0ad5e1d2fe940ea6f9fe4b6f32861))
- **agent:** grow the root filesystem to fill its disk
  ([22136ee](https://github.com/zgeoff/imp/commit/22136eebadfba55fae3a5b24263010c4f9a4cb9d))
- **agent:** imp-agent tar, the guest end of imp cp, at 0.7.0
  ([#24](https://github.com/zgeoff/imp/issues/24))
  ([360f460](https://github.com/zgeoff/imp/commit/360f460c44e5a3c2af06d1ec61dab87811d38ac5))
- **agent:** kill a stopped command's whole process group
  ([c2b7371](https://github.com/zgeoff/imp/commit/c2b7371f1a2f83b068fbd8c5b4a070beb032e4e1)), closes
  [#51](https://github.com/zgeoff/imp/issues/51)
- **agent:** kill what is left of a stopped exec's process group
  ([f245c56](https://github.com/zgeoff/imp/commit/f245c560e8ecc2493215c6ce4edfe4529f2d34cd))
- **agent:** listen serves reverse forwards as the user, at 0.9.0
  ([#64](https://github.com/zgeoff/imp/issues/64))
  ([67fcf4e](https://github.com/zgeoff/imp/commit/67fcf4eb31d6673e512b3d4034e5956ac10096f0))
- **agent:** serve ssh-agent forwarding sockets ([#53](https://github.com/zgeoff/imp/issues/53))
  ([cd978d7](https://github.com/zgeoff/imp/commit/cd978d7ea80cdadb1f40ee506f465f3fb2cf0c9e))
- an exec takes a kill grace and reports the agent's group kill
  ([fc3e3e8](https://github.com/zgeoff/imp/commit/fc3e3e8c43e2fe8ae0c25ac62caf740f70c575c5))
- **api:** add named tokens with scopes to the contract
  ([#29](https://github.com/zgeoff/imp/issues/29))
  ([31114b0](https://github.com/zgeoff/imp/commit/31114b0ae13099c5d9c5277861d3fbb66aa6a306))
- **api:** bind ssh keys to tokens in the contract ([#63](https://github.com/zgeoff/imp/issues/63))
  ([3e9a94a](https://github.com/zgeoff/imp/commit/3e9a94aa91d8c51502886aa344cceb0b7261111b))
- **api:** report the resident memory of each awake imp
  ([85d1e8a](https://github.com/zgeoff/imp/commit/85d1e8a6b29a32b6cb25a3c20566a2097581d2ca))
- **api:** tunnel websocket protocol for imp proxy ([#25](https://github.com/zgeoff/imp/issues/25))
  ([9d8625b](https://github.com/zgeoff/imp/commit/9d8625b3541cfe8ec9fcb056f53f402c511417f0))
- **backup:** keep disk sizes in the manifest
  ([0aafeda](https://github.com/zgeoff/imp/commit/0aafeda269929644945b6a7035c2a7869f454d12))
- **backup:** record each disk's used bytes, and restore by them
  ([db6fa76](https://github.com/zgeoff/imp/commit/db6fa7626748bc7cefaa36f174c1f57e48e3fab2))
- **broker:** tunnels dial public ipv6 when imps have it
  ([#32](https://github.com/zgeoff/imp/issues/32))
  ([188ab11](https://github.com/zgeoff/imp/commit/188ab116e90ff7c3c7cf7362720bc61f6ec8c848))
- **cli:** add imp backup ls, run, restore and check
  ([40973ce](https://github.com/zgeoff/imp/commit/40973cea863f91637cb58d1bfdc8da56f3c4bc64))
- **cli:** add imp events and imp audit --kind api ([#38](https://github.com/zgeoff/imp/issues/38))
  ([d740737](https://github.com/zgeoff/imp/commit/d7407372dbb4ff39f7411c2a8807f465bcc51a0f))
- **cli:** add imp secret, grant, revoke, grants and audit
  ([ad59b7f](https://github.com/zgeoff/imp/commit/ad59b7fbfd45e36c8177f250d3e1d6f0e3ee84f3))
- **cli:** detachable consoles, imp sessions and imp attach
  ([7641435](https://github.com/zgeoff/imp/commit/764143563f864a1a380c3644b66fa3399ef0fc03))
- **client:** add @zgeoff/imp-client and exec tickets
  ([c70bda0](https://github.com/zgeoff/imp/commit/c70bda092b7e3422e6a2d0f71daef41d2e31d295)), closes
  [#17](https://github.com/zgeoff/imp/issues/17)
- **client:** add @zgeoff/imp-client, a typed client for impd
  ([3284973](https://github.com/zgeoff/imp/commit/3284973c105a9417514523a201e42268a49bc8ff))
- **client:** add exec, run and console helpers
  ([0544fa9](https://github.com/zgeoff/imp/commit/0544fa9548d3ee61b467339eb7aa157ef2fb5b95))
- **client:** add exec, run and console helpers to the sdk
  ([227889a](https://github.com/zgeoff/imp/commit/227889a124d3f3a3787dd821804e046cc988413f)), closes
  [#17](https://github.com/zgeoff/imp/issues/17)
- **client:** let the caller open the exec socket
  ([35034b7](https://github.com/zgeoff/imp/commit/35034b7c9d8eebb7f1107604c4d1f83c4accf24f))
- **client:** reverse forwards relay imp clients to the caller
  ([#64](https://github.com/zgeoff/imp/issues/64))
  ([ce86e07](https://github.com/zgeoff/imp/commit/ce86e07514141e8420862cb3647d2ce2e0959bbf))
- **client:** upload a build context from the sdk
  ([0301c0d](https://github.com/zgeoff/imp/commit/0301c0d98e8d3d395cf9d5a7c35d1e0137e23cd5))
- **cli:** host profiles, completions, brew tap and install script
  ([529e866](https://github.com/zgeoff/imp/commit/529e8667cde32d2b7b4d57f03952329af2ce6619)), closes
  [#19](https://github.com/zgeoff/imp/issues/19)
- **cli:** imp cp copies into and out of an imp ([#24](https://github.com/zgeoff/imp/issues/24))
  ([64091f2](https://github.com/zgeoff/imp/commit/64091f2b3aae740906432f410fec5955d8051c22))
- **cli:** imp policy, and imp new --policy and --allow
  ([#26](https://github.com/zgeoff/imp/issues/26))
  ([e04568a](https://github.com/zgeoff/imp/commit/e04568a396a538f4bc62d05bbaa0d9f67f1cc6fc))
- **cli:** imp proxy --reverse relays imp clients to this machine
  ([#64](https://github.com/zgeoff/imp/issues/64))
  ([294ed57](https://github.com/zgeoff/imp/commit/294ed5702b06fa68aea6bd921051e5769a14a0b8))
- **cli:** imp proxy forwards local ports into an imp
  ([8e98e4c](https://github.com/zgeoff/imp/commit/8e98e4c560d12bc6a9487dbc5a4fcc4fbd7d58c4)), closes
  [#25](https://github.com/zgeoff/imp/issues/25)
- **cli:** imp proxy forwards local ports into an imp
  ([#25](https://github.com/zgeoff/imp/issues/25))
  ([2f020f9](https://github.com/zgeoff/imp/commit/2f020f9df167f2ed7db6a940296297e61c33da67))
- **cli:** imp set, imp top, and cpu flags on imp new
  ([#37](https://github.com/zgeoff/imp/issues/37))
  ([326196e](https://github.com/zgeoff/imp/commit/326196ec81a63a6b4f07ec986636fbc99f7d91aa))
- **cli:** imp token key add, ls and rm, and new --ssh-key
  ([#63](https://github.com/zgeoff/imp/issues/63))
  ([598da72](https://github.com/zgeoff/imp/commit/598da7273bc57d7932b96131d10b9e0d8fa5da92))
- **cli:** imp token new, ls, rm and whoami ([#29](https://github.com/zgeoff/imp/issues/29))
  ([d257301](https://github.com/zgeoff/imp/commit/d2573013d18e63c56698dc991ec433de4933f5f0))
- **cli:** note an imp whose agent stopped answering
  ([3fce9ab](https://github.com/zgeoff/imp/commit/3fce9ab6461685c8a975a9f8eb50037c53a5eb7d)), closes
  [#39](https://github.com/zgeoff/imp/issues/39)
- **cli:** note cold boots and outdated parts in imp ls
  ([9451def](https://github.com/zgeoff/imp/commit/9451def6556319e3b5107ffb1fbbe6eeeeae1b80))
- **cli:** note imps an older impd booted
  ([456a498](https://github.com/zgeoff/imp/commit/456a498d593ddbee8bc7725873868ed9870ce164))
- **cli:** pack and upload the build context for imp image build
  ([329b9d2](https://github.com/zgeoff/imp/commit/329b9d2be573f4fcab57e309fdcf3bb8ae73eed5))
- **cli:** print shell completions with imp completion
  ([dce4ba9](https://github.com/zgeoff/imp/commit/dce4ba990d0aba21feb7792c5f0b00c0d7cfe3e9))
- **cli:** save impd hosts with imp login and pick one with --host
  ([2248a81](https://github.com/zgeoff/imp/commit/2248a81ac3a97a46dcc3ac15e88f30d996105050))
- **cli:** send the build context's exact size as its content-length
  ([6125114](https://github.com/zgeoff/imp/commit/6125114e7ccedab586701bc6c133b522426e9f98))
- **cli:** serve imps as mcp tools over stdio with imp mcp
  ([f065796](https://github.com/zgeoff/imp/commit/f0657965743df19343d00f7c479ee6838cbfd94d))
- **cli:** show boot status in imp info and after an upgrade
  ([1fb9131](https://github.com/zgeoff/imp/commit/1fb9131ae0a67f34cd770d0cfadbe64c0cb47781))
- credential connectors through a host-side broker
  ([331b007](https://github.com/zgeoff/imp/commit/331b007aaf8845bd4f3e8e7aed1c2d7043cbd962)), closes
  [#15](https://github.com/zgeoff/imp/issues/15)
- **daemon:** /tunnel websocket to a port in an imp ([#25](https://github.com/zgeoff/imp/issues/25))
  ([cbaa687](https://github.com/zgeoff/imp/commit/cbaa6870ad6429b2f5f165bd4349d8e825807651))
- **daemon:** a cpu limit and weight per imp in a cgroup
  ([#37](https://github.com/zgeoff/imp/issues/37))
  ([aa30993](https://github.com/zgeoff/imp/commit/aa309934a8fa1c5c46add0c6d918a6af5c1deb58))
- **daemon:** add a zfs storage backend
  ([1d394b9](https://github.com/zgeoff/imp/commit/1d394b96b811890bca969e3795ae70cfa4ee4899))
- **daemon:** add backup config and a restic wrapper
  ([51bb10c](https://github.com/zgeoff/imp/commit/51bb10ce76426e3ec2b12dcb43bc12b3d13f0fc5))
- **daemon:** add the https settings and the dns providers
  ([c920a3a](https://github.com/zgeoff/imp/commit/c920a3ac74997861a2f12cea3c8c98cfc67806fb))
- **daemon:** adopt or kill the vms a dead impd left at reconcile
  ([f6fbdb7](https://github.com/zgeoff/imp/commit/f6fbdb7e56e07ca7e3fe3828e9353fcd6b47e528))
- **daemon:** an imp.disk.used gauge from the disk usage cache
  ([a354387](https://github.com/zgeoff/imp/commit/a354387001aa279e9e09d67a2d21cbeb7b9a3fde)), closes
  [#37](https://github.com/zgeoff/imp/issues/37)
- **daemon:** audit each imp proxy tunnel as it opens
  ([2c4fd6f](https://github.com/zgeoff/imp/commit/2c4fd6ffb3ab59afc6f1bf495d68e505a931226e))
- **daemon:** authenticate /exec with single-use tickets
  ([6ac6fd4](https://github.com/zgeoff/imp/commit/6ac6fd437fb3495227a090be9d65ce2d4cf4cb85))
- **daemon:** back up imps with restic and restore them
  ([3721255](https://github.com/zgeoff/imp/commit/3721255ea930a2d676a065a9c2ac15ca70dd1d97))
- **daemon:** broker credentials for imps through a host-side proxy
  ([0feea06](https://github.com/zgeoff/imp/commit/0feea06cdc14aa776c93aa7d371a6d637b921fb0))
- **daemon:** build images from a context streamed by the client
  ([62773d9](https://github.com/zgeoff/imp/commit/62773d90c509010d38d16d380a7f5643edbd3c55))
- **daemon:** choose the storage backend by config
  ([92b1bc5](https://github.com/zgeoff/imp/commit/92b1bc5cfd501b61cb96349c46d8c2430ef98d08))
- **daemon:** count cold boots and outdated imps in system.info
  ([b0515fc](https://github.com/zgeoff/imp/commit/b0515fc47173ceaf126ecfd1651c2457d4047a28))
- **daemon:** egress rules, nft ruleset and dns resolver
  ([#26](https://github.com/zgeoff/imp/issues/26))
  ([ef63318](https://github.com/zgeoff/imp/commit/ef6331863b46bedb2a4a620bcaa4da55f004ce66))
- **daemon:** enforce an egress policy per imp ([#26](https://github.com/zgeoff/imp/issues/26))
  ([ddaf871](https://github.com/zgeoff/imp/commit/ddaf871d8e4d4d5ee2934c7604073f4c9389caf1))
- **daemon:** enforce token scopes and imp patterns on every route
  ([#29](https://github.com/zgeoff/imp/issues/29))
  ([b418db6](https://github.com/zgeoff/imp/commit/b418db6169e716c5ed84cb34a93712aa0dc9c13a))
- **daemon:** export opentelemetry metrics and spans when asked
  ([#38](https://github.com/zgeoff/imp/issues/38))
  ([a0699ac](https://github.com/zgeoff/imp/commit/a0699acadf1ce185f06940a5748b6229b14aed2f))
- **daemon:** forward the ssh-agent into an imp ([#53](https://github.com/zgeoff/imp/issues/53))
  ([6a8618e](https://github.com/zgeoff/imp/commit/6a8618ea5710b0c64c27be5f933a3c2c67b0a601))
- **daemon:** hold disk room before a sleep waits or pauses
  ([6372f6e](https://github.com/zgeoff/imp/commit/6372f6eebe255b0eff2ee7ad6f830b9eed471f3d)), closes
  [#39](https://github.com/zgeoff/imp/issues/39)
- **daemon:** issue a wildcard certificate with acme dns-01
  ([5aa3396](https://github.com/zgeoff/imp/commit/5aa33966178f156b130220ec3fe138d9887bbb70))
- **daemon:** let wake refuse an imp in error, and tighten exec grants
  ([ee6e8f9](https://github.com/zgeoff/imp/commit/ee6e8f9ab97ec7a29c6fdc9c4c8f46f4b5d91de9))
- **daemon:** list, kill and attach detachable sessions
  ([b501d2d](https://github.com/zgeoff/imp/commit/b501d2d672fafb15d916b8d06b79a4924566a269))
- **daemon:** restore grants by name and fetch one file at a time
  ([e4dde1a](https://github.com/zgeoff/imp/commit/e4dde1a3e2e793c1853acfcd60984e47e0725272))
- **daemon:** restore snapshots across an upgrade and say why not
  ([4accb37](https://github.com/zgeoff/imp/commit/4accb3700adee6e9754ae7549b5abe2c2f31cbdb))
- **daemon:** reverse forwards over /tunnel, one relay per accept
  ([#64](https://github.com/zgeoff/imp/issues/64))
  ([9f5036b](https://github.com/zgeoff/imp/commit/9f5036bb0c9d35f8d6ad2a05671e9c20ccd5edb4))
- **daemon:** sample each running imp's cpu, network and memory
  ([#37](https://github.com/zgeoff/imp/issues/37))
  ([9f80607](https://github.com/zgeoff/imp/commit/9f806077ee2cc15bc25d5a13eee0e367c9e7be46))
- **daemon:** serve imps at https://&lt;name&gt;.&lt;domain&gt; on the tailnet
  ([c3478cc](https://github.com/zgeoff/imp/commit/c3478cc0e552d32aafc293ccf633481a5363ce9f))
- **daemon:** serve mcp over http at /mcp
  ([63a7ec1](https://github.com/zgeoff/imp/commit/63a7ec1c67db2c91f439c13b032a45b4c539f2dd)), closes
  [#50](https://github.com/zgeoff/imp/issues/50)
- **daemon:** serve the dashboard and sign it in with a session cookie
  ([c869535](https://github.com/zgeoff/imp/commit/c869535185ea99001f8f4d2a67cf98a387858bcd))
- **daemon:** services api client, serve wrapper and host id
  ([#30](https://github.com/zgeoff/imp/issues/30))
  ([8e80c38](https://github.com/zgeoff/imp/commit/8e80c38a45111860c1f5b0727525b0a0aa96eb2c))
- **daemon:** ssh gateway
  ([70c4be2](https://github.com/zgeoff/imp/commit/70c4be274ca6c52cd5864e99e46d3736ee76d934))
- **daemon:** ssh logins with a bound key run as its token
  ([#63](https://github.com/zgeoff/imp/issues/63))
  ([9f45e07](https://github.com/zgeoff/imp/commit/9f45e07956fffaaf4f1d8d72fb3c6d3a03c699d6))
- **daemon:** store named tokens hashed, beside the root token
  ([#29](https://github.com/zgeoff/imp/issues/29))
  ([9f19610](https://github.com/zgeoff/imp/commit/9f196103ec910a79282c6c0af9a064b979a68a38))
- **daemon:** store ssh keys bound to tokens ([#63](https://github.com/zgeoff/imp/issues/63))
  ([124f67d](https://github.com/zgeoff/imp/commit/124f67dcf634e79ed7952cee19366471a5c3d56c))
- **daemon:** stream imp lifecycle events and audit api calls
  ([#38](https://github.com/zgeoff/imp/issues/38))
  ([1f84fbc](https://github.com/zgeoff/imp/commit/1f84fbcc39402e0bab78039fbfbf6872fc5a4ed6))
- **daemon:** tar tool execs as root, with stdin acks
  ([#24](https://github.com/zgeoff/imp/issues/24))
  ([8387c12](https://github.com/zgeoff/imp/commit/8387c12cd0d0f2283aa5f36d126c8fab4d48a3dc))
- **daemon:** use a host-only secure session cookie over https
  ([a0c9558](https://github.com/zgeoff/imp/commit/a0c9558ee6a730e8f985de786ddd89ee7a179ea5))
- **daemon:** watch for agents that stop answering
  ([3a97467](https://github.com/zgeoff/imp/commit/3a974678f9237690441f9b5e229878767289602a)), closes
  [#39](https://github.com/zgeoff/imp/issues/39)
- **dashboard:** add the web dashboard on tanstack router and the sdk
  ([5ec738f](https://github.com/zgeoff/imp/commit/5ec738fe5cad54d691b4d2ec763648b0131778e0))
- **dashboard:** cpu column and a cpu panel with limit form
  ([#37](https://github.com/zgeoff/imp/issues/37))
  ([6e6df94](https://github.com/zgeoff/imp/commit/6e6df94ef59d4569688f21e14a89dfe4deacee9d))
- **dashboard:** follow impd's event stream in place of a 2 s poll
  ([#38](https://github.com/zgeoff/imp/issues/38))
  ([bd35934](https://github.com/zgeoff/imp/commit/bd3593448eccb67ea933a137fbcfcfc86f06d013))
- **dashboard:** list the ssh keys bound to each token
  ([#63](https://github.com/zgeoff/imp/issues/63))
  ([f969f0a](https://github.com/zgeoff/imp/commit/f969f0aba80afce60cc2855baa6def8a3b5590c2))
- **dashboard:** manage tokens and show who is logged in
  ([#29](https://github.com/zgeoff/imp/issues/29))
  ([931ce30](https://github.com/zgeoff/imp/commit/931ce30922e4ad7c6936a29e716f3c974f445e64))
- **dashboard:** show an imp's https url first
  ([b6324d6](https://github.com/zgeoff/imp/commit/b6324d659a5185838c80362a4f4eacd299807dbf))
- **deploy:** add upgrade.sh that sleeps imps before the restart
  ([9f541f8](https://github.com/zgeoff/imp/commit/9f541f86df24a477e096d24c2a1bae319adee719))
- **deploy:** bootstrap a zfs pool with --storage zfs
  ([e9a5eb9](https://github.com/zgeoff/imp/commit/e9a5eb9baa9c6930b21f16e4ed6e168099891f49))
- **deploy:** bootstrap ubuntu 26.04
  ([3921332](https://github.com/zgeoff/imp/commit/3921332939adcd04bd16b377e627fd16d604c580))
- **deploy:** check the live storage backend in the health phase
  ([39288e8](https://github.com/zgeoff/imp/commit/39288e8f9eed9bc73033e80953b209d11a210a85))
- **deploy:** one-command server bootstrap
  ([7f87178](https://github.com/zgeoff/imp/commit/7f87178b7c491dc901eae830c0a562b8ea8fd957)), closes
  [#9](https://github.com/zgeoff/imp/issues/9)
- **deploy:** one-command server bootstrap
  ([8f6ae3d](https://github.com/zgeoff/imp/commit/8f6ae3d9347551c30f4179d66f9d2ba055f93aa3))
- **deploy:** size a loop file from the free space on /
  ([ec536a2](https://github.com/zgeoff/imp/commit/ec536a2c8cae271013730b23d98caa6b1a113d92))
- detachable sessions
  ([fe475eb](https://github.com/zgeoff/imp/commit/fe475ebc30ec5914e9f707de8a21823715d09526)), closes
  [#13](https://github.com/zgeoff/imp/issues/13)
- **dev:** read the tailscale key from 1password before .env
  ([ca9e093](https://github.com/zgeoff/imp/commit/ca9e093059d75a62b8081d408f19958684d6c18a))
- **dev:** read the tailscale key from 1password, with .env as fallback
  ([1ded041](https://github.com/zgeoff/imp/commit/1ded041ac9d2e4baab17c579add161deff20bc64))
- **dev:** write the tailnet names oauth file from 1password
  ([#30](https://github.com/zgeoff/imp/issues/30))
  ([61c92ae](https://github.com/zgeoff/imp/commit/61c92aeaf4e73048150f6f365c7d1d4e9e2a9ed0))
- disk budget and per-imp disk use
  ([52658ee](https://github.com/zgeoff/imp/commit/52658ee7a5e2581782f0c1340f263ca939534c0e)), closes
  [#21](https://github.com/zgeoff/imp/issues/21)
- disk sizes on create, and a resize that only grows
  ([dd4c7bd](https://github.com/zgeoff/imp/commit/dd4c7bd74c23e35bbf54df1358f2d334e0f79fb0))
- disk use in imp top and the dashboard ([#37](https://github.com/zgeoff/imp/issues/37))
  ([fb5e019](https://github.com/zgeoff/imp/commit/fb5e0192be7c1a132363bad09af479198725487e))
- **egress:** ipv6 in every slot chain, box allow6 sets and nat66
  ([#32](https://github.com/zgeoff/imp/issues/32))
  ([871e77d](https://github.com/zgeoff/imp/commit/871e77db34f3d999036f5cf036123f07e31aeed8))
- forward the user's ssh-agent into an imp
  ([0b299d2](https://github.com/zgeoff/imp/commit/0b299d2ace27554aef1676f8c1a2e9a0e94c546c)), closes
  [#53](https://github.com/zgeoff/imp/issues/53)
- **host:** give imps a cgroup tree in a private cgroup namespace
  ([#37](https://github.com/zgeoff/imp/issues/37))
  ([1f96894](https://github.com/zgeoff/imp/commit/1f96894f111dad537a31820858ea61c7aff3c09e))
- **host:** ipv6 on the taps: ndp only, no ra, nothing unasked in
  ([#32](https://github.com/zgeoff/imp/issues/32))
  ([9a34d96](https://github.com/zgeoff/imp/commit/9a34d96f514d7c1a74312ed3427c55ec7008ed1f))
- **host:** mount a zfs dataset as the data dir
  ([ec9de15](https://github.com/zgeoff/imp/commit/ec9de15547d06b632f92ef0cd3f49721552946eb))
- **host:** nftables, conntrack and the egress resolver port
  ([#26](https://github.com/zgeoff/imp/issues/26))
  ([79a3103](https://github.com/zgeoff/imp/commit/79a3103b05081f177ffbd60150bade4846f62c3a))
- **host:** open the broker port to guests and filter spoofed sources
  ([4dcfbcf](https://github.com/zgeoff/imp/commit/4dcfbcfc0f82f65081a4505ab64a09813ca68ea3))
- https urls on your own domain
  ([780e522](https://github.com/zgeoff/imp/commit/780e5223184a2afa825d0629d3f536dbb7e6b503)), closes
  [#16](https://github.com/zgeoff/imp/issues/16)
- **https:** serve chosen imps to the internet
  ([8268eda](https://github.com/zgeoff/imp/commit/8268edae4ab8153c29ef27ea8cfcab087e3038ae)), closes
  [#52](https://github.com/zgeoff/imp/issues/52)
- **images:** size an image's ext4 to its tree
  ([7df8bce](https://github.com/zgeoff/imp/commit/7df8bceedb42612ad4e230567945a7b562b1ca25))
- **images:** upload a build context from the client
  ([38c8c71](https://github.com/zgeoff/imp/commit/38c8c715fb3afc04b2ec0d7ac5eb2a1793ab3efa))
- imp cp copies files in and out of an imp
  ([5feb3ce](https://github.com/zgeoff/imp/commit/5feb3ce51f20b187824428687c082406508eee8b)), closes
  [#24](https://github.com/zgeoff/imp/issues/24)
- **imps:** a new ipv6 prefix boots cold; imp info says no ipv6
  ([#32](https://github.com/zgeoff/imp/issues/32))
  ([3cdf5a6](https://github.com/zgeoff/imp/commit/3cdf5a60466a70ac8b509e30379b9922782db0d1))
- **mcp:** add a streamable http transport and a pattern guard
  ([6bd91fa](https://github.com/zgeoff/imp/commit/6bd91fa8ea1b7968abba0c5d7b087411d94681a6))
- **mcp:** add an mcp server package with imp tools
  ([74507d1](https://github.com/zgeoff/imp/commit/74507d1ef64a2334fc5aaa624322b8f8c6182624))
- **mcp:** let the agent kill a stopped command's process group
  ([753448a](https://github.com/zgeoff/imp/commit/753448ac438ec0a4f561f2faf869bf84d3fb90ec))
- **mcp:** serve imps as mcp tools with imp mcp
  ([15eca71](https://github.com/zgeoff/imp/commit/15eca7115eb4443e8556584ce8766bb78f6a3eb2)), closes
  [#20](https://github.com/zgeoff/imp/issues/20)
- **mcp:** serve mcp over http from impd with scoped tokens
  ([1235313](https://github.com/zgeoff/imp/commit/1235313917b85302bf3af0770f8f23e0a0b0c258)), closes
  [#50](https://github.com/zgeoff/imp/issues/50)
- **net:** an ipv6 /64 per host, a /128 per imp on its tap
  ([#32](https://github.com/zgeoff/imp/issues/32))
  ([35c506a](https://github.com/zgeoff/imp/commit/35c506ae20994706fb0acef0a54f7fb0cba54f55))
- **net:** per-imp tailnet names through tailscale services
  ([5713e38](https://github.com/zgeoff/imp/commit/5713e3800d3f0f89b58a9235234b4c95f3a47bf1)), closes
  [#30](https://github.com/zgeoff/imp/issues/30)
- off-host backups with restic
  ([30673d6](https://github.com/zgeoff/imp/commit/30673d6fd20b28f47805f67b2669ed5b2f24d157)), closes
  [#12](https://github.com/zgeoff/imp/issues/12)
- per-imp tailnet names as tailscale services, opt-in
  ([#30](https://github.com/zgeoff/imp/issues/30))
  ([540589e](https://github.com/zgeoff/imp/commit/540589e3f833e9531949997e9e05de1537818d38))
- **release:** install the cli with a checked install script
  ([5c35cc8](https://github.com/zgeoff/imp/commit/5c35cc81bdbdc7655990ffb0f53bb7d5143885a4))
- **release:** update the homebrew formula in the tap
  ([9f14870](https://github.com/zgeoff/imp/commit/9f1487071c3c91cbca249b5e30c1d63c96a59312))
- reverse forwards from an imp back to the client
  ([da77e24](https://github.com/zgeoff/imp/commit/da77e242cb9d999ddb68b515af84df876d4e33dc)), closes
  [#64](https://github.com/zgeoff/imp/issues/64)
- scoped tokens and tailnet identity
  ([972ff74](https://github.com/zgeoff/imp/commit/972ff742873b52b21b4a6ed41115535460552d2a)), closes
  [#29](https://github.com/zgeoff/imp/issues/29)
- **scripts:** add a kvm probe that fails fast without /dev/kvm
  ([d8493bf](https://github.com/zgeoff/imp/commit/d8493bf761b822a1bd7d21b8735c789459bf25b7))
- **scripts:** let dev.sh use a host image built elsewhere
  ([9dfb983](https://github.com/zgeoff/imp/commit/9dfb9830fcec9046f8947316fa956b23deaadf90))
- **security:** egress policy per imp
  ([e4ab5ab](https://github.com/zgeoff/imp/commit/e4ab5ab493708681e1a9945c6acffd82bf3e1435)), closes
  [#26](https://github.com/zgeoff/imp/issues/26)
- service add --http-port, and recorded in services.list
  ([15e9635](https://github.com/zgeoff/imp/commit/15e96350c47fa25ca3a47c0f4d4568037f782071)), closes
  [#23](https://github.com/zgeoff/imp/issues/23)
- services api, imp service and imp logs, protocol 0.10.0
  ([#23](https://github.com/zgeoff/imp/issues/23))
  ([d5b5b11](https://github.com/zgeoff/imp/commit/d5b5b1132f23fd2ffce9fdb361ecc8a4c109c93b))
- show boot status after an upgrade in imp info
  ([54ab78f](https://github.com/zgeoff/imp/commit/54ab78f07b7bfa9ae46d2e2e4ac560ec664a94b2)), closes
  [#49](https://github.com/zgeoff/imp/issues/49)
- ssh into an imp through impd's ssh gateway
  ([37335cd](https://github.com/zgeoff/imp/commit/37335cdef483d18971ebccb3eb8bc8154a63bd45)), closes
  [#14](https://github.com/zgeoff/imp/issues/14)
- **ssh:** bind ssh keys to scoped tokens
  ([0436331](https://github.com/zgeoff/imp/commit/0436331cddbdee70ebdab95a7be21be3afc24b1c)), closes
  [#63](https://github.com/zgeoff/imp/issues/63)
- **ssh:** remote forwards listen in the guest, on loopback
  ([#64](https://github.com/zgeoff/imp/issues/64))
  ([9941228](https://github.com/zgeoff/imp/commit/99412282cd7dd904c7427957c89fa582c6aa7d91))
- **storage:** a disk budget with a reserve no write may take
  ([acc3d61](https://github.com/zgeoff/imp/commit/acc3d61429e97c0809e33acc6de22fab91006d88))
- **storage:** a gc behind a storage gate
  ([a2de654](https://github.com/zgeoff/imp/commit/a2de6546d30fbc833689a42337a246e96c642ce3))
- **storage:** add backup copies and backup trees for xfs and zfs
  ([0109e41](https://github.com/zgeoff/imp/commit/0109e41e0c2984a0871128e4d01a04499dfcfcba))
- **storage:** grow a stopped disk's filesystem on the host
  ([5fd883c](https://github.com/zgeoff/imp/commit/5fd883c078b170733731256b40c46de5a39253fd))
- **storage:** measure each imp's exclusive and shared disk usage
  ([4b8f49e](https://github.com/zgeoff/imp/commit/4b8f49e89b13fad31d20feb073bc63cddad085b8))
- **storage:** one disk ledger, and a usage pass that resumes
  ([0f2cbc0](https://github.com/zgeoff/imp/commit/0f2cbc00bf88b897738b9d5226ceaa99667f842e))
- stream imp events, audit api calls and export metrics
  ([1072ade](https://github.com/zgeoff/imp/commit/1072adec1cea5914b21cc216193ffa712b5df175)), closes
  [#38](https://github.com/zgeoff/imp/issues/38)
- templates, images made from an imp's disk
  ([8faee61](https://github.com/zgeoff/imp/commit/8faee61085b528cb3a94cbbb0199840fde522362)), closes
  [#22](https://github.com/zgeoff/imp/issues/22)
- upgrade impd without losing imps
  ([e13b0a4](https://github.com/zgeoff/imp/commit/e13b0a41b04f606dcbfa81545d86140e93b6cf56)), closes
  [#10](https://github.com/zgeoff/imp/issues/10)
- web dashboard served by impd
  ([f4a0391](https://github.com/zgeoff/imp/commit/f4a0391cf8ff03a808ca0533ffe9ca74a2fcbc2f)), closes
  [#18](https://github.com/zgeoff/imp/issues/18)
- zfs storage backend
  ([4581294](https://github.com/zgeoff/imp/commit/458129432a65bb3c95eee0b16e513f8c33cf6062)), closes
  [#11](https://github.com/zgeoff/imp/issues/11)

### Bug Fixes

- **agent:** a copy into the imp keeps the holes of a file
  ([#24](https://github.com/zgeoff/imp/issues/24))
  ([ee87cce](https://github.com/zgeoff/imp/commit/ee87ccebd9f8f52d36130c611feb74920e501d8d))
- **agent:** a copy takes the owner of the directory it lands in
  ([#24](https://github.com/zgeoff/imp/issues/24))
  ([3b38ea4](https://github.com/zgeoff/imp/commit/3b38ea4c9f226818c4b7c2feaa0504ef881a6e9b))
- **agent:** dial unix sockets as the image user, protocol 0.6.0
  ([#60](https://github.com/zgeoff/imp/issues/60))
  ([dcccdee](https://github.com/zgeoff/imp/commit/dcccdeeb931c50fba3f1e5fcee28e9b8a4080c33))
- **agent:** gofmt the session viewer, and gate pushes on the go job
  ([94ab9be](https://github.com/zgeoff/imp/commit/94ab9beb4504f0efc51ca4d77255e69a5c1a1742)), closes
  [#13](https://github.com/zgeoff/imp/issues/13)
- **agent:** keep an unsent exit and bound viewers that stop reading
  ([968c664](https://github.com/zgeoff/imp/commit/968c66468fd083c21298dd45e38a8c69e46eacc0))
- **agent:** kill the dial helper by pidfd, its stdio on /dev/null
  ([#60](https://github.com/zgeoff/imp/issues/60))
  ([029e3d0](https://github.com/zgeoff/imp/commit/029e3d0c6a09ece8222e7ee6f895932ff34faa17))
- **agent:** kill the process group when cgroup.kill fails
  ([fcabcff](https://github.com/zgeoff/imp/commit/fcabcff2b12d45a2b85d8ff96e8ea0028891abbb)), closes
  [#69](https://github.com/zgeoff/imp/issues/69)
- **agent:** leave uptime out of ping when the clock read fails
  ([47fcb71](https://github.com/zgeoff/imp/commit/47fcb71a8d13f4ba1eee7310d1333bea0b51e568)), closes
  [#33](https://github.com/zgeoff/imp/issues/33)
- **agent:** reset the dial test's target only after the half-close
  ([60e147e](https://github.com/zgeoff/imp/commit/60e147e534704f1257fe8ccd3d38c65675809b78))
- an atomic fake size file, and wait for the e2e usage pass
  ([d86bd6b](https://github.com/zgeoff/imp/commit/d86bd6b19f231bac98008cfb311c9bb7f4ff5419))
- **api:** type exec frames so a browser websocket accepts them
  ([3ee5429](https://github.com/zgeoff/imp/commit/3ee54296d20be015297c4d61fb8b5dcb10ddc961))
- **backup:** a restored image joins the storage gate until its row
  ([079dc9f](https://github.com/zgeoff/imp/commit/079dc9f217869f80456342dce00bbaf8e98f0204))
- **backup:** cap prune lock retries and name the lock holder
  ([c71bebc](https://github.com/zgeoff/imp/commit/c71bebc759758061c309ee24b79ca1c644b8df39))
- **backup:** check found data against allocated bytes, not errno
  ([a1946f0](https://github.com/zgeoff/imp/commit/a1946f0840992588ff459a1f3aa91cbae8cb60a8))
- **backup:** wait for restic locks and list snapshots without one
  ([6c02a4e](https://github.com/zgeoff/imp/commit/6c02a4e9c2cdcb3f846ce7c15e9c4a1539b49bc0))
- **backup:** wait for restic locks and list snapshots without one
  ([3cb33f2](https://github.com/zgeoff/imp/commit/3cb33f272acedb0330d0ff7058fc3c7ec919d787))
- **broker:** keep plain-tunnel tests off the network
  ([58c9a6f](https://github.com/zgeoff/imp/commit/58c9a6f2d8c8030d1405817ea96ef53b55f955f4))
- **build:** keep ssh2's optional cpu-features out of the impd binary
  ([5c654d3](https://github.com/zgeoff/imp/commit/5c654d3c1ab08e3b3babb8acd040161d6b8f4c14))
- **cli:** end exec sessions cleanly on every failure and signal
  ([7ed046e](https://github.com/zgeoff/imp/commit/7ed046eb92e295ecf217400f2b3cdba022a46697))
- **client:** bound unread exec output and stop on cancel
  ([eb87eb0](https://github.com/zgeoff/imp/commit/eb87eb014e07fc6b117860e19dd57c747b301df3))
- **client:** make the awake helper one wake call that rides out restarts
  ([9bdb563](https://github.com/zgeoff/imp/commit/9bdb56380221148dfa95985b4eaa5073052b147c))
- **client:** open the login shell of the image's user, not root's
  ([d5c366c](https://github.com/zgeoff/imp/commit/d5c366cb1fd2f3229bc20c0fb06970ede4a50138))
- **client:** reject an abort during the connect with its reason
  ([5ea0f54](https://github.com/zgeoff/imp/commit/5ea0f54e9dbe4cecd33fcaf3d287a504b3eed4b9))
- **client:** treat a socket error before open as a refused upgrade
  ([17b7eb1](https://github.com/zgeoff/imp/commit/17b7eb12c385f73d9223740a38dd4f80ebf9ed16))
- **cli:** exit 2 for usage errors and a bad impd url
  ([2f34047](https://github.com/zgeoff/imp/commit/2f340470c361edbc3e362f8c97474e1b54004ec1))
- **cli:** harden host config, the token prompt and --host
  ([6807d78](https://github.com/zgeoff/imp/commit/6807d78ada93fe8caf7ded5a6e9754510b2d39e8))
- **cli:** harden the exec session core and its tests
  ([8a50226](https://github.com/zgeoff/imp/commit/8a502261999718fee7656b65fe7ef06ddeedf45b))
- **cli:** hide the arguments after -- from citty
  ([c839ceb](https://github.com/zgeoff/imp/commit/c839cebc31a3cc2ece59d17bb71b7f962503a664))
- **cli:** keep keys typed while a session attaches again
  ([4bd8f57](https://github.com/zgeoff/imp/commit/4bd8f573e2a0e09160171520572208c4ecac7820))
- **cli:** keep the impd url path prefix and fall back on an empty one
  ([4c1497c](https://github.com/zgeoff/imp/commit/4c1497c1a90953387cb62b0c3df3333cde54f3c9))
- **cli:** make exec and console robust
  ([f6a3a72](https://github.com/zgeoff/imp/commit/f6a3a723d1acb5f11808251fa2347de1224d4092)), closes
  [#42](https://github.com/zgeoff/imp/issues/42)
- **cli:** pack the context as buildx sends it with any ignore file
  ([98a698b](https://github.com/zgeoff/imp/commit/98a698b7d132be16df86c96e8a8702b5eba2099b))
- **cli:** print the validation issues of a bad request
  ([1cb54ce](https://github.com/zgeoff/imp/commit/1cb54ce755c0ad738014effb0728ae6135e77504))
- **cli:** proxy close codes, bad json, port hints and retries
  ([#25](https://github.com/zgeoff/imp/issues/25))
  ([5859d87](https://github.com/zgeoff/imp/commit/5859d87c08b228221c04f9cace689bec741d8f1c))
- **cli:** reverse forwards retry impd restarts, end with the imp
  ([#64](https://github.com/zgeoff/imp/issues/64))
  ([97068f5](https://github.com/zgeoff/imp/commit/97068f54ab6486f210822aec750ccf16202280cc))
- **cli:** safer reattach, detach key forms and mode reset
  ([5775105](https://github.com/zgeoff/imp/commit/5775105d95eed5f5b102ae72383b4a801a8c8bf8))
- **cli:** show boot status as unknown for an older impd
  ([1d3665d](https://github.com/zgeoff/imp/commit/1d3665dd729f60cafdd5d6d032bf1ea2f53c4f10))
- **cli:** validate arguments and make command output consistent
  ([bea70f4](https://github.com/zgeoff/imp/commit/bea70f45850bc5514eaf4eaedf12ede4d1e9c5c7))
- **daemon:** a reverse forward's listener holds a tunnel slot
  ([#64](https://github.com/zgeoff/imp/issues/64))
  ([166ec47](https://github.com/zgeoff/imp/commit/166ec47867a4f7398fef8e629e3e6709bf752235))
- **daemon:** a tool exec needs manage scope, and no ticket
  ([#24](https://github.com/zgeoff/imp/issues/24))
  ([07c26b1](https://github.com/zgeoff/imp/commit/07c26b12af59d6484786435128c7eb62ca8466c2))
- **daemon:** allow a zfs minor version skew with a warning
  ([cf8362a](https://github.com/zgeoff/imp/commit/cf8362a3dd604628cdc874afefbf0033fedab751))
- **daemon:** bound resolver tcp, reply ttls and upstream ids
  ([#26](https://github.com/zgeoff/imp/issues/26))
  ([404ce47](https://github.com/zgeoff/imp/commit/404ce4725c86630de562f60b74e536a0845a4f37))
- **daemon:** bound the young-guest wait and skip it for the governor
  ([c655703](https://github.com/zgeoff/imp/commit/c65570307e3c78f181e0a08b008e5f18dcd171d2)), closes
  [#33](https://github.com/zgeoff/imp/issues/33)
- **daemon:** build the guest's ca bundle there and retry on failure
  ([38c1c1a](https://github.com/zgeoff/imp/commit/38c1c1a6f5d1c8bb66ae209f1db3f4849c60fedb))
- **daemon:** cap long timers at the runtime's limit
  ([abbc951](https://github.com/zgeoff/imp/commit/abbc951dd44f77bd8f7b2f7139d6f1008ffa21e9))
- **daemon:** cap the event stream's end timer at setTimeout's limit
  ([830b437](https://github.com/zgeoff/imp/commit/830b437606e659eedc91368fad7dd741a9a0d882))
- **daemon:** check broker tunnels against the latest policy
  ([#26](https://github.com/zgeoff/imp/issues/26))
  ([7f67783](https://github.com/zgeoff/imp/commit/7f67783c09811e66f7c9ee6a36369aeba62a3409))
- **daemon:** check the dns api url, the ca file and the test provider
  ([3fa10b8](https://github.com/zgeoff/imp/commit/3fa10b84ecc756ac69e95db094e9a85b0becd7c4))
- **daemon:** clear a gone imp's service without a drain first
  ([#30](https://github.com/zgeoff/imp/issues/30))
  ([ad577bb](https://github.com/zgeoff/imp/commit/ad577bb9f477da61a5fe35115b38ed332aad12d7))
- **daemon:** close a socket revoked before it opens
  ([#29](https://github.com/zgeoff/imp/issues/29))
  ([68fde3b](https://github.com/zgeoff/imp/commit/68fde3b832333075a5a393c53496725a958548d2))
- **daemon:** close a tunnel that passes its window ([#25](https://github.com/zgeoff/imp/issues/25))
  ([990949d](https://github.com/zgeoff/imp/commit/990949dcbf195787d4f71fbb789a84c6ed644a56))
- **daemon:** confirm enxio, check restored egress, reset backoff
  ([6766181](https://github.com/zgeoff/imp/commit/6766181e7969f0aea96a420c02c854dcff19aebc))
- **daemon:** count the tunnel cap by imp id, not name
  ([#25](https://github.com/zgeoff/imp/issues/25))
  ([74cefa2](https://github.com/zgeoff/imp/commit/74cefa2c6a8d9240f1e9dd78ea5d3cc9f9db89cc))
- **daemon:** drop stale restic locks before each backup run
  ([a226d9e](https://github.com/zgeoff/imp/commit/a226d9e5891e6c7a847bd044af28d6c804d28c15))
- **daemon:** enforce sleeps every eligible imp when short of budget
  ([aa2ff6a](https://github.com/zgeoff/imp/commit/aa2ff6a086579fb8f0af4a62a0754e27d4a5bfed)), closes
  [#46](https://github.com/zgeoff/imp/issues/46)
- **daemon:** enforce sleeps every eligible imp when short of budget
  ([f69efb8](https://github.com/zgeoff/imp/commit/f69efb82e284e4b469fd57236a432853b0f1c34c)), closes
  [#46](https://github.com/zgeoff/imp/issues/46)
- **daemon:** find an existing acme account before making one
  ([8d1959b](https://github.com/zgeoff/imp/commit/8d1959bee5c266701ab058fc20a80475de338d77))
- **daemon:** flush a snapshot's files before its record
  ([4146fcb](https://github.com/zgeoff/imp/commit/4146fcbdd14251acc1acd843b59b36552eef248d)), closes
  [#39](https://github.com/zgeoff/imp/issues/39)
- **daemon:** hand peer handles only to /rpc, /exec and /tunnel
  ([#29](https://github.com/zgeoff/imp/issues/29))
  ([88a7bf3](https://github.com/zgeoff/imp/commit/88a7bf37708d25a22918c34fe35662853a283726))
- **daemon:** harden the dashboard session against imps
  ([ba6f01c](https://github.com/zgeoff/imp/commit/ba6f01ca3bf62ef6100df977fdeac15c3d10e2b1))
- **daemon:** judge /mcp origins by the dashboard's same-origin rule
  ([0e7380d](https://github.com/zgeoff/imp/commit/0e7380da50cc436c717c91001573700612f59453))
- **daemon:** keep a woken vm that will not stop off the disk
  ([89d2e0a](https://github.com/zgeoff/imp/commit/89d2e0a76a1e8074883f8a449a876c782f8ba2cf))
- **daemon:** keep frozen guests out of the zfs reclaim queue
  ([1f9ee54](https://github.com/zgeoff/imp/commit/1f9ee54dd5a2aaf83c49c03cbdcf7abf768590ba))
- **daemon:** kill an image build when its client disconnects
  ([1f430af](https://github.com/zgeoff/imp/commit/1f430afb0e4f1418d9c477225a7d32117c01707b))
- **daemon:** make meta.json the commit record of a snapshot
  ([0fe55e1](https://github.com/zgeoff/imp/commit/0fe55e1b4eb9d6804a4adeea9610161a5df4474d))
- **daemon:** never replace a dns record impd did not make
  ([a437046](https://github.com/zgeoff/imp/commit/a437046b9c9b24b4dfbd9ab49e385f92bffa3d46))
- **daemon:** never unbind a key that authorized_keys lists
  ([#63](https://github.com/zgeoff/imp/issues/63))
  ([630ea7c](https://github.com/zgeoff/imp/commit/630ea7c60c12019556b4887bed04608ab03cd09e))
- **daemon:** pass the session to the api on the bare domain
  ([69beef4](https://github.com/zgeoff/imp/commit/69beef4997110090858cdad65fcad0f22f5c8699))
- **daemon:** pick again after each governor sleep
  ([bf8481b](https://github.com/zgeoff/imp/commit/bf8481b7a19b8856a43af20c5b2c957e27af1ded))
- **daemon:** refuse a session on an agent from before sessions
  ([8f4de56](https://github.com/zgeoff/imp/commit/8f4de56e2c17d1bab39dd7772b5d26085471e02f))
- **daemon:** refuse api and proxy ports inside the imp ports
  ([5277669](https://github.com/zgeoff/imp/commit/52776697e733dae780788c3c6324f48472aa52e5))
- **daemon:** refuse egress tcp with a reset so live flows end
  ([#26](https://github.com/zgeoff/imp/issues/26))
  ([db94b54](https://github.com/zgeoff/imp/commit/db94b54c20eed081ee85c75ad5bd108fdfafa64a))
- **daemon:** repair crashed image builds and write the marker late
  ([b609842](https://github.com/zgeoff/imp/commit/b609842e07f5be1929299c74fae8e698fa531bf3))
- **daemon:** report an old agent as outdated for every session op
  ([4fd846b](https://github.com/zgeoff/imp/commit/4fd846bd74c676650fe180615fdcf5b19b59a427))
- **daemon:** restart only the silent vm the watchdog saw
  ([a2b4914](https://github.com/zgeoff/imp/commit/a2b491400d1f406f29d92e15af0d1e602b3e4bd2)), closes
  [#39](https://github.com/zgeoff/imp/issues/39)
- **daemon:** restore every block when lseek cannot tell holes apart
  ([c6b0c53](https://github.com/zgeoff/imp/commit/c6b0c5334f6d0f03bdad276766b40e87b9000f04))
- **daemon:** reuse the acme account by its stored url
  ([53d9895](https://github.com/zgeoff/imp/commit/53d989539ecf3487f57611954fb2045e9b74e30c))
- **daemon:** run a scheduled backup once it is due
  ([e364d5e](https://github.com/zgeoff/imp/commit/e364d5eda47793d92421aa373d4eda7d3fb50cf3))
- **daemon:** serialize slot changes with policy rollbacks
  ([#26](https://github.com/zgeoff/imp/issues/26))
  ([70bd00a](https://github.com/zgeoff/imp/commit/70bd00a17312b67380ce85e4ef6fb77e8395b4f1))
- **daemon:** set a wake's snapshot record aside before the load
  ([c89ee5e](https://github.com/zgeoff/imp/commit/c89ee5eb2564d346419f6c4b769409549ebaea52)), closes
  [#39](https://github.com/zgeoff/imp/issues/39)
- **daemon:** skip the node's own tailnet addresses, know its v6
  ([#29](https://github.com/zgeoff/imp/issues/29))
  ([686275d](https://github.com/zgeoff/imp/commit/686275dfc0b55c0e26584ed9943ea6ac39feba4c))
- **daemon:** spawn firecracker and hash the kernel once at start
  ([db12964](https://github.com/zgeoff/imp/commit/db12964cc2381b5c03527b52df298896ba38c93d))
- **daemon:** stop the upstream request when the client goes away
  ([8a3a677](https://github.com/zgeoff/imp/commit/8a3a67758e78c357995331bb1ab437b82a7fdd94))
- **daemon:** undo a policy change that nft does not take
  ([#26](https://github.com/zgeoff/imp/issues/26))
  ([5ed7bc0](https://github.com/zgeoff/imp/commit/5ed7bc08450228251d8365304187bcf597908520))
- **daemon:** unix socket forwards need agent 0.6.0 ([#60](https://github.com/zgeoff/imp/issues/60))
  ([7afc776](https://github.com/zgeoff/imp/commit/7afc77690ebe8c83c96d3aa55214a032b87f0093))
- **daemon:** wait for a young guest before a sleep
  ([bfac671](https://github.com/zgeoff/imp/commit/bfac671fda13be038df5feb59fa19f64f7dc22c4)), closes
  [#33](https://github.com/zgeoff/imp/issues/33)
- **daemon:** wait for a zfs reclaim at shutdown and in tests
  ([c03e603](https://github.com/zgeoff/imp/commit/c03e603f95d21050103fb67c2a3abf037f92fc61))
- **dashboard:** clear state on logout and follow an ended session
  ([ad18360](https://github.com/zgeoff/imp/commit/ad183604e51202e09829deb45f9dc691b6cb1b03))
- **dashboard:** never redirect from an unmounted console
  ([fe3a999](https://github.com/zgeoff/imp/commit/fe3a999dffbb998886ac9678c419ca37b9995755))
- **db:** number the token ssh keys migration 008
  ([ed3d197](https://github.com/zgeoff/imp/commit/ed3d1971918a0d90843d22f6a65cb39563153dd3))
- **deploy:** drop the blanked key from the running container
  ([47bf6a5](https://github.com/zgeoff/imp/commit/47bf6a550e67b76c10e7ea2fd830f1168311f6b4))
- **deploy:** embed the env template with the https settings
  ([bb9f366](https://github.com/zgeoff/imp/commit/bb9f366adae5e377e99f0ce6c25cac7c8d4e5417))
- **deploy:** let --storage zfs take an env file copied from the template
  ([d8930d4](https://github.com/zgeoff/imp/commit/d8930d4d4d6361563303f6978edff448b21b5119))
- **deploy:** refuse sudo without -e before the firewall phase
  ([229c516](https://github.com/zgeoff/imp/commit/229c516d1cc75e140e73bbb75fd28a1ca8095739))
- **deploy:** refuse zfs when fstab mounts /var/lib/imp
  ([810ba9d](https://github.com/zgeoff/imp/commit/810ba9d6aa6bbee16c0114e8e443e0ceaa96b363))
- **deploy:** review fixes for the server bootstrap
  ([a7216a8](https://github.com/zgeoff/imp/commit/a7216a8181157fb994ca453c99766ea7c5709a93))
- **deploy:** stop upgrade.sh when listing imps fails
  ([7689ac2](https://github.com/zgeoff/imp/commit/7689ac240104936dce0761b00ef5ad6afd178bfd))
- **deploy:** treat built-in modules and a joined node as present
  ([ae506e0](https://github.com/zgeoff/imp/commit/ae506e0ed6a3db171c36641fa4beae1683731bb1))
- **deps:** ignore a node-forge advisory that impd never hits
  ([34fdb45](https://github.com/zgeoff/imp/commit/34fdb45cfd6a8ece49968f80390162fdf535f2d5)), closes
  [#16](https://github.com/zgeoff/imp/issues/16)
- **dev:** keep the tailscale key out of traces and ask op once
  ([bf64471](https://github.com/zgeoff/imp/commit/bf6447198c2eeae4a17569f0521b8bbbd2f7be59))
- **dev:** read the tailscale key from 1password only when a run needs it
  ([7924b0b](https://github.com/zgeoff/imp/commit/7924b0b2ccd17ce8dd9b11a42d9c0fe0ce99de29))
- disk sizes reach the event stream; usage follows the write feed
  ([047e2ac](https://github.com/zgeoff/imp/commit/047e2acd1c89fd938e2333580ac423b11857e62b))
- **e2e:** put the ignore-unknown line before every ssh host block
  ([3df70c0](https://github.com/zgeoff/imp/commit/3df70c0b70752aa79107ae9ccf82340a6f69dbf1))
- **egress:** block ::/96, ::ffff:0:0:0/96 and 100::/64 for imps
  ([#32](https://github.com/zgeoff/imp/issues/32))
  ([f2c6977](https://github.com/zgeoff/imp/commit/f2c69774dc37803798818cfdbcfcec8b96dfda5a))
- **host:** check guest sources per tap; keep the broker to guests
  ([1c051ee](https://github.com/zgeoff/imp/commit/1c051ee14333da3a07e4e1cb69b73085c83c0104))
- **host:** install dev dependencies in the release compile stage
  ([289fcd8](https://github.com/zgeoff/imp/commit/289fcd889ddd204b4f5645ff8ef71861a5f397d8)), closes
  [#7](https://github.com/zgeoff/imp/issues/7)
- **host:** refuse to mount a loop file that is still attached
  ([8050a82](https://github.com/zgeoff/imp/commit/8050a82294eb81dd4b9c7bff14361d5376933e4e)), closes
  [#39](https://github.com/zgeoff/imp/issues/39)
- **https:** keep the acme account key with its url
  ([31706c5](https://github.com/zgeoff/imp/commit/31706c5da442d34d01437e330735b69047f49525))
- **mcp:** answer a cancelled create, fork or restore
  ([badc37a](https://github.com/zgeoff/imp/commit/badc37adee35496ba98cb8b3f3d54e6558515fd2))
- **mcp:** keep utf-8 characters whole at the output cut
  ([85bcbd8](https://github.com/zgeoff/imp/commit/85bcbd8708a01f42a2dfe79b4fd1b5196bcbf19a))
- **mcp:** kill what is left of a stopped command's group
  ([2f9e0af](https://github.com/zgeoff/imp/commit/2f9e0afedd3ed7181756f1eab0d3984d9b5bbfc1))
- **mcp:** write through symlinks and refuse directories
  ([1da7654](https://github.com/zgeoff/imp/commit/1da7654bc3d5a9869a41675b43e0613789125e8f))
- **net:** drop non-guest broker traffic in raw prerouting
  ([418862c](https://github.com/zgeoff/imp/commit/418862c0da79241f52090aadd75dcbb3a7c53a9a))
- **net:** ipv6 fails closed; host prefixes match in any spelling
  ([#32](https://github.com/zgeoff/imp/issues/32))
  ([ffdc76b](https://github.com/zgeoff/imp/commit/ffdc76bf8a10f17b53be221c55b2682d03697cda))
- **net:** keep the acme account key and url together
  ([647c2fd](https://github.com/zgeoff/imp/commit/647c2fdc5f68de804e467233e943ccc77299edfc))
- **net:** move the v0.1.1 acme account into account.json
  ([68a2451](https://github.com/zgeoff/imp/commit/68a2451caa0785ad79f6c48f914456753bff2a1b))
- **net:** write ipv6 sysctls only when they differ ([#32](https://github.com/zgeoff/imp/issues/32))
  ([4ffb9bb](https://github.com/zgeoff/imp/commit/4ffb9bbdd7aaad66bc1b8d182982a0d73f6ac4c3))
- pick again after each governor sleep
  ([dc8a01c](https://github.com/zgeoff/imp/commit/dc8a01c0d615b7a73a3dc368b6ca71459fd3465e)), closes
  [#47](https://github.com/zgeoff/imp/issues/47)
- point the public limits comment at its docs, and gate on lint:docs
  ([d8f8eef](https://github.com/zgeoff/imp/commit/d8f8eefbf4239738d450a3a6d2838f96a94963c6))
- **release:** give npm publish a ./ path to the tarball
  ([7cb1378](https://github.com/zgeoff/imp/commit/7cb13785e4de0aa2247456e7e7266266be9649c0))
- **release:** keep the tap token out of git config, fail on bad binaries
  ([88efc46](https://github.com/zgeoff/imp/commit/88efc4604c26451ed4c47a3abb511df8b5e6943c))
- **release:** make the binary executable before brew runs it
  ([a218b8d](https://github.com/zgeoff/imp/commit/a218b8d83c7b540067864f7faa79383a8ad2f6fe))
- **scripts:** destroy zfs test pools by force and keep stuck files
  ([671381c](https://github.com/zgeoff/imp/commit/671381c8d190241806d4ca4916bf1712d6a7156a))
- show an agent error's code once, and rebuild the dev drive on up
  ([65d3256](https://github.com/zgeoff/imp/commit/65d32565a16f025a6d2a3b463fc6358cd4b7fc47))
- **ssh:** one listen per remote forward key, even at once
  ([#64](https://github.com/zgeoff/imp/issues/64))
  ([9b98e48](https://github.com/zgeoff/imp/commit/9b98e481804d6e650cae55ff319b8037cb092e2c))
- **ssh:** refuse forwards to impd's own sockets under /run/imp
  ([#53](https://github.com/zgeoff/imp/issues/53))
  ([8fc99b6](https://github.com/zgeoff/imp/commit/8fc99b6f82ae18fdd7562682589b7877998ae980))
- **storage:** drop a running imp's xfs backup copy when the tree closes
  ([34b6138](https://github.com/zgeoff/imp/commit/34b61387aa7d04525fe1042c104c3c878ada3733))
- **storage:** mount zfs backup clones with -o ro
  ([403f90d](https://github.com/zgeoff/imp/commit/403f90d5f7eac569d2e1749e3d5b0ec2e40cc6cf))
- **test:** take test ports from below the kernel's ephemeral range
  ([c8f004a](https://github.com/zgeoff/imp/commit/c8f004acd7860c647ea52321c99f6571824d8479))
- unix socket forwards dial as the image user
  ([99e01dd](https://github.com/zgeoff/imp/commit/99e01dde5482fa9d8e30aa429a49f35defdc87d7)), closes
  [#60](https://github.com/zgeoff/imp/issues/60)
- wait for a young guest before a sleep, so its wake is fast
  ([9c3bc37](https://github.com/zgeoff/imp/commit/9c3bc370c153883df94175700e4e4925386c17cc)), closes
  [#33](https://github.com/zgeoff/imp/issues/33)
- wakes pass the disk reserve; an old agent's grow is agent_outdated
  ([f2f2836](https://github.com/zgeoff/imp/commit/f2f2836df1deb90e1161061816137e4fd4e829bc))

### Performance Improvements

- **daemon:** skip holes when a restore writes a disk
  ([db245ce](https://github.com/zgeoff/imp/commit/db245ce9c13bd2dce9ebf7870bbe1b56fd62fcc9))

## [0.11.0](https://github.com/zgeoff/imp/compare/v0.10.0...v0.11.0) (2026-10-02)

### Features

- service add --http-port, and recorded in services.list
  ([15e9635](https://github.com/zgeoff/imp/commit/15e96350c47fa25ca3a47c0f4d4568037f782071)), closes
  [#23](https://github.com/zgeoff/imp/issues/23)

## [0.10.0](https://github.com/zgeoff/imp/compare/v0.9.0...v0.10.0) (2026-10-02)

### Features

- **cli:** imp set, imp top, and cpu flags on imp new
  ([#37](https://github.com/zgeoff/imp/issues/37))
  ([326196e](https://github.com/zgeoff/imp/commit/326196ec81a63a6b4f07ec986636fbc99f7d91aa))
- **daemon:** a cpu limit and weight per imp in a cgroup
  ([#37](https://github.com/zgeoff/imp/issues/37))
  ([aa30993](https://github.com/zgeoff/imp/commit/aa309934a8fa1c5c46add0c6d918a6af5c1deb58))
- **daemon:** an imp.disk.used gauge from the disk usage cache
  ([a354387](https://github.com/zgeoff/imp/commit/a354387001aa279e9e09d67a2d21cbeb7b9a3fde)), closes
  [#37](https://github.com/zgeoff/imp/issues/37)
- **daemon:** sample each running imp's cpu, network and memory
  ([#37](https://github.com/zgeoff/imp/issues/37))
  ([9f80607](https://github.com/zgeoff/imp/commit/9f806077ee2cc15bc25d5a13eee0e367c9e7be46))
- **dashboard:** cpu column and a cpu panel with limit form
  ([#37](https://github.com/zgeoff/imp/issues/37))
  ([6e6df94](https://github.com/zgeoff/imp/commit/6e6df94ef59d4569688f21e14a89dfe4deacee9d))
- disk use in imp top and the dashboard ([#37](https://github.com/zgeoff/imp/issues/37))
  ([fb5e019](https://github.com/zgeoff/imp/commit/fb5e0192be7c1a132363bad09af479198725487e))
- **host:** give imps a cgroup tree in a private cgroup namespace
  ([#37](https://github.com/zgeoff/imp/issues/37))
  ([1f96894](https://github.com/zgeoff/imp/commit/1f96894f111dad537a31820858ea61c7aff3c09e))

## [0.9.0](https://github.com/zgeoff/imp/compare/v0.8.0...v0.9.0) (2026-10-02)

### Features

- **images:** upload a build context from the client
  ([38c8c71](https://github.com/zgeoff/imp/commit/38c8c715fb3afc04b2ec0d7ac5eb2a1793ab3efa))

## [0.8.0](https://github.com/zgeoff/imp/compare/v0.7.0...v0.8.0) (2026-10-02)

### Features

- **agent:** kill a stopped command's whole process group
  ([c2b7371](https://github.com/zgeoff/imp/commit/c2b7371f1a2f83b068fbd8c5b4a070beb032e4e1)), closes
  [#51](https://github.com/zgeoff/imp/issues/51)
- **agent:** kill what is left of a stopped exec's process group
  ([f245c56](https://github.com/zgeoff/imp/commit/f245c560e8ecc2493215c6ce4edfe4529f2d34cd))
- an exec takes a kill grace and reports the agent's group kill
  ([fc3e3e8](https://github.com/zgeoff/imp/commit/fc3e3e8c43e2fe8ae0c25ac62caf740f70c575c5))
- **api:** bind ssh keys to tokens in the contract ([#63](https://github.com/zgeoff/imp/issues/63))
  ([3e9a94a](https://github.com/zgeoff/imp/commit/3e9a94aa91d8c51502886aa344cceb0b7261111b))
- **client:** let the caller open the exec socket
  ([35034b7](https://github.com/zgeoff/imp/commit/35034b7c9d8eebb7f1107604c4d1f83c4accf24f))
- **cli:** imp token key add, ls and rm, and new --ssh-key
  ([#63](https://github.com/zgeoff/imp/issues/63))
  ([598da72](https://github.com/zgeoff/imp/commit/598da7273bc57d7932b96131d10b9e0d8fa5da92))
- **daemon:** serve mcp over http at /mcp
  ([63a7ec1](https://github.com/zgeoff/imp/commit/63a7ec1c67db2c91f439c13b032a45b4c539f2dd)), closes
  [#50](https://github.com/zgeoff/imp/issues/50)
- **daemon:** ssh logins with a bound key run as its token
  ([#63](https://github.com/zgeoff/imp/issues/63))
  ([9f45e07](https://github.com/zgeoff/imp/commit/9f45e07956fffaaf4f1d8d72fb3c6d3a03c699d6))
- **daemon:** store ssh keys bound to tokens ([#63](https://github.com/zgeoff/imp/issues/63))
  ([124f67d](https://github.com/zgeoff/imp/commit/124f67dcf634e79ed7952cee19366471a5c3d56c))
- **dashboard:** list the ssh keys bound to each token
  ([#63](https://github.com/zgeoff/imp/issues/63))
  ([f969f0a](https://github.com/zgeoff/imp/commit/f969f0aba80afce60cc2855baa6def8a3b5590c2))
- **deploy:** one-command server bootstrap
  ([7f87178](https://github.com/zgeoff/imp/commit/7f87178b7c491dc901eae830c0a562b8ea8fd957)), closes
  [#9](https://github.com/zgeoff/imp/issues/9)
- **mcp:** add a streamable http transport and a pattern guard
  ([6bd91fa](https://github.com/zgeoff/imp/commit/6bd91fa8ea1b7968abba0c5d7b087411d94681a6))
- **mcp:** let the agent kill a stopped command's process group
  ([753448a](https://github.com/zgeoff/imp/commit/753448ac438ec0a4f561f2faf869bf84d3fb90ec))
- **mcp:** serve mcp over http from impd with scoped tokens
  ([1235313](https://github.com/zgeoff/imp/commit/1235313917b85302bf3af0770f8f23e0a0b0c258)), closes
  [#50](https://github.com/zgeoff/imp/issues/50)
- **ssh:** bind ssh keys to scoped tokens
  ([0436331](https://github.com/zgeoff/imp/commit/0436331cddbdee70ebdab95a7be21be3afc24b1c)), closes
  [#63](https://github.com/zgeoff/imp/issues/63)

### Bug Fixes

- **daemon:** cap long timers at the runtime's limit
  ([abbc951](https://github.com/zgeoff/imp/commit/abbc951dd44f77bd8f7b2f7139d6f1008ffa21e9))
- **daemon:** cap the event stream's end timer at setTimeout's limit
  ([830b437](https://github.com/zgeoff/imp/commit/830b437606e659eedc91368fad7dd741a9a0d882))
- **daemon:** judge /mcp origins by the dashboard's same-origin rule
  ([0e7380d](https://github.com/zgeoff/imp/commit/0e7380da50cc436c717c91001573700612f59453))
- **daemon:** never unbind a key that authorized_keys lists
  ([#63](https://github.com/zgeoff/imp/issues/63))
  ([630ea7c](https://github.com/zgeoff/imp/commit/630ea7c60c12019556b4887bed04608ab03cd09e))
- **db:** number the token ssh keys migration 008
  ([ed3d197](https://github.com/zgeoff/imp/commit/ed3d1971918a0d90843d22f6a65cb39563153dd3))
- **deploy:** refuse zfs when fstab mounts /var/lib/imp
  ([810ba9d](https://github.com/zgeoff/imp/commit/810ba9d6aa6bbee16c0114e8e443e0ceaa96b363))
- **dev:** read the tailscale key from 1password only when a run needs it
  ([7924b0b](https://github.com/zgeoff/imp/commit/7924b0b2ccd17ce8dd9b11a42d9c0fe0ce99de29))
- **e2e:** put the ignore-unknown line before every ssh host block
  ([3df70c0](https://github.com/zgeoff/imp/commit/3df70c0b70752aa79107ae9ccf82340a6f69dbf1))

## [0.7.0](https://github.com/zgeoff/imp/compare/v0.6.0...v0.7.0) (2026-10-02)

### Features

- **security:** egress policy per imp
  ([e4ab5ab](https://github.com/zgeoff/imp/commit/e4ab5ab493708681e1a9945c6acffd82bf3e1435)), closes
  [#26](https://github.com/zgeoff/imp/issues/26)

### Bug Fixes

- **daemon:** serialize slot changes with policy rollbacks
  ([#26](https://github.com/zgeoff/imp/issues/26))
  ([70bd00a](https://github.com/zgeoff/imp/commit/70bd00a17312b67380ce85e4ef6fb77e8395b4f1))

## [0.6.0](https://github.com/zgeoff/imp/compare/v0.5.0...v0.6.0) (2026-10-02)

### Features

- **dev:** read the tailscale key from 1password, with .env as fallback
  ([1ded041](https://github.com/zgeoff/imp/commit/1ded041ac9d2e4baab17c579add161deff20bc64))

### Bug Fixes

- **dev:** keep the tailscale key out of traces and ask op once
  ([bf64471](https://github.com/zgeoff/imp/commit/bf6447198c2eeae4a17569f0521b8bbbd2f7be59))

## [0.5.0](https://github.com/zgeoff/imp/compare/v0.4.0...v0.5.0) (2026-10-02)

### Features

- **agent:** grow the root filesystem to fill its disk
  ([22136ee](https://github.com/zgeoff/imp/commit/22136eebadfba55fae3a5b24263010c4f9a4cb9d))
- **backup:** keep disk sizes in the manifest
  ([0aafeda](https://github.com/zgeoff/imp/commit/0aafeda269929644945b6a7035c2a7869f454d12))
- **backup:** record each disk's used bytes, and restore by them
  ([db6fa76](https://github.com/zgeoff/imp/commit/db6fa7626748bc7cefaa36f174c1f57e48e3fab2))
- disk budget and per-imp disk use
  ([52658ee](https://github.com/zgeoff/imp/commit/52658ee7a5e2581782f0c1340f263ca939534c0e)), closes
  [#21](https://github.com/zgeoff/imp/issues/21)
- disk sizes on create, and a resize that only grows
  ([dd4c7bd](https://github.com/zgeoff/imp/commit/dd4c7bd74c23e35bbf54df1358f2d334e0f79fb0))
- **images:** size an image's ext4 to its tree
  ([7df8bce](https://github.com/zgeoff/imp/commit/7df8bceedb42612ad4e230567945a7b562b1ca25))
- **storage:** a disk budget with a reserve no write may take
  ([acc3d61](https://github.com/zgeoff/imp/commit/acc3d61429e97c0809e33acc6de22fab91006d88))
- **storage:** a gc behind a storage gate
  ([a2de654](https://github.com/zgeoff/imp/commit/a2de6546d30fbc833689a42337a246e96c642ce3))
- **storage:** grow a stopped disk's filesystem on the host
  ([5fd883c](https://github.com/zgeoff/imp/commit/5fd883c078b170733731256b40c46de5a39253fd))
- **storage:** measure each imp's exclusive and shared disk usage
  ([4b8f49e](https://github.com/zgeoff/imp/commit/4b8f49e89b13fad31d20feb073bc63cddad085b8))
- **storage:** one disk ledger, and a usage pass that resumes
  ([0f2cbc0](https://github.com/zgeoff/imp/commit/0f2cbc00bf88b897738b9d5226ceaa99667f842e))

### Bug Fixes

- **agent:** dial unix sockets as the image user, protocol 0.6.0
  ([#60](https://github.com/zgeoff/imp/issues/60))
  ([dcccdee](https://github.com/zgeoff/imp/commit/dcccdeeb931c50fba3f1e5fcee28e9b8a4080c33))
- **agent:** kill the dial helper by pidfd, its stdio on /dev/null
  ([#60](https://github.com/zgeoff/imp/issues/60))
  ([029e3d0](https://github.com/zgeoff/imp/commit/029e3d0c6a09ece8222e7ee6f895932ff34faa17))
- an atomic fake size file, and wait for the e2e usage pass
  ([d86bd6b](https://github.com/zgeoff/imp/commit/d86bd6b19f231bac98008cfb311c9bb7f4ff5419))
- **backup:** a restored image joins the storage gate until its row
  ([079dc9f](https://github.com/zgeoff/imp/commit/079dc9f217869f80456342dce00bbaf8e98f0204))
- **daemon:** unix socket forwards need agent 0.6.0 ([#60](https://github.com/zgeoff/imp/issues/60))
  ([7afc776](https://github.com/zgeoff/imp/commit/7afc77690ebe8c83c96d3aa55214a032b87f0093))
- disk sizes reach the event stream; usage follows the write feed
  ([047e2ac](https://github.com/zgeoff/imp/commit/047e2acd1c89fd938e2333580ac423b11857e62b))
- unix socket forwards dial as the image user
  ([99e01dd](https://github.com/zgeoff/imp/commit/99e01dde5482fa9d8e30aa429a49f35defdc87d7)), closes
  [#60](https://github.com/zgeoff/imp/issues/60)
- wakes pass the disk reserve; an old agent's grow is agent_outdated
  ([f2f2836](https://github.com/zgeoff/imp/commit/f2f2836df1deb90e1161061816137e4fd4e829bc))

## [0.4.0](https://github.com/zgeoff/imp/compare/v0.3.0...v0.4.0) (2026-10-02)

### Features

- **cli:** add imp events and imp audit --kind api ([#38](https://github.com/zgeoff/imp/issues/38))
  ([d740737](https://github.com/zgeoff/imp/commit/d7407372dbb4ff39f7411c2a8807f465bcc51a0f))
- **cli:** imp proxy forwards local ports into an imp
  ([8e98e4c](https://github.com/zgeoff/imp/commit/8e98e4c560d12bc6a9487dbc5a4fcc4fbd7d58c4)), closes
  [#25](https://github.com/zgeoff/imp/issues/25)
- **cli:** imp proxy forwards local ports into an imp
  ([#25](https://github.com/zgeoff/imp/issues/25))
  ([2f020f9](https://github.com/zgeoff/imp/commit/2f020f9df167f2ed7db6a940296297e61c33da67))
- **daemon:** export opentelemetry metrics and spans when asked
  ([#38](https://github.com/zgeoff/imp/issues/38))
  ([a0699ac](https://github.com/zgeoff/imp/commit/a0699acadf1ce185f06940a5748b6229b14aed2f))
- **daemon:** stream imp lifecycle events and audit api calls
  ([#38](https://github.com/zgeoff/imp/issues/38))
  ([1f84fbc](https://github.com/zgeoff/imp/commit/1f84fbcc39402e0bab78039fbfbf6872fc5a4ed6))
- **dashboard:** follow impd's event stream in place of a 2 s poll
  ([#38](https://github.com/zgeoff/imp/issues/38))
  ([bd35934](https://github.com/zgeoff/imp/commit/bd3593448eccb67ea933a137fbcfcfc86f06d013))
- stream imp events, audit api calls and export metrics
  ([1072ade](https://github.com/zgeoff/imp/commit/1072adec1cea5914b21cc216193ffa712b5df175)), closes
  [#38](https://github.com/zgeoff/imp/issues/38)

### Bug Fixes

- **cli:** proxy close codes, bad json, port hints and retries
  ([#25](https://github.com/zgeoff/imp/issues/25))
  ([5859d87](https://github.com/zgeoff/imp/commit/5859d87c08b228221c04f9cace689bec741d8f1c))
- **daemon:** close a tunnel that passes its window ([#25](https://github.com/zgeoff/imp/issues/25))
  ([990949d](https://github.com/zgeoff/imp/commit/990949dcbf195787d4f71fbb789a84c6ed644a56))
- **daemon:** count the tunnel cap by imp id, not name
  ([#25](https://github.com/zgeoff/imp/issues/25))
  ([74cefa2](https://github.com/zgeoff/imp/commit/74cefa2c6a8d9240f1e9dd78ea5d3cc9f9db89cc))

## [0.3.0](https://github.com/zgeoff/imp/compare/v0.2.2...v0.3.0) (2026-10-02)

### Features

- forward the user's ssh-agent into an imp
  ([0b299d2](https://github.com/zgeoff/imp/commit/0b299d2ace27554aef1676f8c1a2e9a0e94c546c)), closes
  [#53](https://github.com/zgeoff/imp/issues/53)

### Bug Fixes

- **backup:** wait for restic locks and list snapshots without one
  ([6c02a4e](https://github.com/zgeoff/imp/commit/6c02a4e9c2cdcb3f846ce7c15e9c4a1539b49bc0))

## [0.2.2](https://github.com/zgeoff/imp/compare/v0.2.1...v0.2.2) (2026-10-02)

### Bug Fixes

- **https:** keep the acme account key with its url
  ([31706c5](https://github.com/zgeoff/imp/commit/31706c5da442d34d01437e330735b69047f49525))
- **net:** keep the acme account key and url together
  ([647c2fd](https://github.com/zgeoff/imp/commit/647c2fdc5f68de804e467233e943ccc77299edfc))
- **net:** move the v0.1.1 acme account into account.json
  ([68a2451](https://github.com/zgeoff/imp/commit/68a2451caa0785ad79f6c48f914456753bff2a1b))
- **test:** take test ports from below the kernel's ephemeral range
  ([c8f004a](https://github.com/zgeoff/imp/commit/c8f004acd7860c647ea52321c99f6571824d8479))

## [0.2.1](https://github.com/zgeoff/imp/compare/v0.2.0...v0.2.1) (2026-10-02)

### Bug Fixes

- **agent:** leave uptime out of ping when the clock read fails
  ([47fcb71](https://github.com/zgeoff/imp/commit/47fcb71a8d13f4ba1eee7310d1333bea0b51e568)), closes
  [#33](https://github.com/zgeoff/imp/issues/33)
- **build:** keep ssh2's optional cpu-features out of the impd binary
  ([5c654d3](https://github.com/zgeoff/imp/commit/5c654d3c1ab08e3b3babb8acd040161d6b8f4c14))
- **daemon:** bound the young-guest wait and skip it for the governor
  ([c655703](https://github.com/zgeoff/imp/commit/c65570307e3c78f181e0a08b008e5f18dcd171d2)), closes
  [#33](https://github.com/zgeoff/imp/issues/33)
- **daemon:** wait for a young guest before a sleep
  ([bfac671](https://github.com/zgeoff/imp/commit/bfac671fda13be038df5feb59fa19f64f7dc22c4)), closes
  [#33](https://github.com/zgeoff/imp/issues/33)
- wait for a young guest before a sleep, so its wake is fast
  ([9c3bc37](https://github.com/zgeoff/imp/commit/9c3bc370c153883df94175700e4e4925386c17cc)), closes
  [#33](https://github.com/zgeoff/imp/issues/33)

## [0.2.0](https://github.com/zgeoff/imp/compare/v0.1.1...v0.2.0) (2026-10-02)

### Features

- **cli:** show boot status in imp info and after an upgrade
  ([1fb9131](https://github.com/zgeoff/imp/commit/1fb9131ae0a67f34cd770d0cfadbe64c0cb47781))
- **daemon:** count cold boots and outdated imps in system.info
  ([b0515fc](https://github.com/zgeoff/imp/commit/b0515fc47173ceaf126ecfd1651c2457d4047a28))
- show boot status after an upgrade in imp info
  ([54ab78f](https://github.com/zgeoff/imp/commit/54ab78f07b7bfa9ae46d2e2e4ac560ec664a94b2)), closes
  [#49](https://github.com/zgeoff/imp/issues/49)

### Bug Fixes

- **cli:** show boot status as unknown for an older impd
  ([1d3665d](https://github.com/zgeoff/imp/commit/1d3665dd729f60cafdd5d6d032bf1ea2f53c4f10))

## [0.1.1](https://github.com/zgeoff/imp/compare/v0.1.0...v0.1.1) (2026-10-02)

### Bug Fixes

- **daemon:** pick again after each governor sleep
  ([bf8481b](https://github.com/zgeoff/imp/commit/bf8481b7a19b8856a43af20c5b2c957e27af1ded))
- pick again after each governor sleep
  ([dc8a01c](https://github.com/zgeoff/imp/commit/dc8a01c0d615b7a73a3dc368b6ca71459fd3465e)), closes
  [#47](https://github.com/zgeoff/imp/issues/47)
- **release:** give npm publish a ./ path to the tarball
  ([7cb1378](https://github.com/zgeoff/imp/commit/7cb13785e4de0aa2247456e7e7266266be9649c0))
- **storage:** mount zfs backup clones with -o ro
  ([403f90d](https://github.com/zgeoff/imp/commit/403f90d5f7eac569d2e1749e3d5b0ec2e40cc6cf))

## 0.1.0 (2026-10-02)

### Features

- **agent:** detachable sessions with replay and mode tracking
  ([67fd3cf](https://github.com/zgeoff/imp/commit/67fd3cf68e004b7cdbc4609b25783823c09f78e0))
- **api:** report the resident memory of each awake imp
  ([85d1e8a](https://github.com/zgeoff/imp/commit/85d1e8a6b29a32b6cb25a3c20566a2097581d2ca))
- **cli:** add imp secret, grant, revoke, grants and audit
  ([ad59b7f](https://github.com/zgeoff/imp/commit/ad59b7fbfd45e36c8177f250d3e1d6f0e3ee84f3))
- **cli:** detachable consoles, imp sessions and imp attach
  ([7641435](https://github.com/zgeoff/imp/commit/764143563f864a1a380c3644b66fa3399ef0fc03))
- **client:** add @zgeoff/imp-client and exec tickets
  ([c70bda0](https://github.com/zgeoff/imp/commit/c70bda092b7e3422e6a2d0f71daef41d2e31d295)), closes
  [#17](https://github.com/zgeoff/imp/issues/17)
- **client:** add @zgeoff/imp-client, a typed client for impd
  ([3284973](https://github.com/zgeoff/imp/commit/3284973c105a9417514523a201e42268a49bc8ff))
- **client:** add exec, run and console helpers
  ([0544fa9](https://github.com/zgeoff/imp/commit/0544fa9548d3ee61b467339eb7aa157ef2fb5b95))
- **client:** add exec, run and console helpers to the sdk
  ([227889a](https://github.com/zgeoff/imp/commit/227889a124d3f3a3787dd821804e046cc988413f)), closes
  [#17](https://github.com/zgeoff/imp/issues/17)
- **cli:** host profiles, completions, brew tap and install script
  ([529e866](https://github.com/zgeoff/imp/commit/529e8667cde32d2b7b4d57f03952329af2ce6619)), closes
  [#19](https://github.com/zgeoff/imp/issues/19)
- **cli:** note cold boots and outdated parts in imp ls
  ([9451def](https://github.com/zgeoff/imp/commit/9451def6556319e3b5107ffb1fbbe6eeeeae1b80))
- **cli:** note imps an older impd booted
  ([456a498](https://github.com/zgeoff/imp/commit/456a498d593ddbee8bc7725873868ed9870ce164))
- **cli:** print shell completions with imp completion
  ([dce4ba9](https://github.com/zgeoff/imp/commit/dce4ba990d0aba21feb7792c5f0b00c0d7cfe3e9))
- **cli:** save impd hosts with imp login and pick one with --host
  ([2248a81](https://github.com/zgeoff/imp/commit/2248a81ac3a97a46dcc3ac15e88f30d996105050))
- **cli:** serve imps as mcp tools over stdio with imp mcp
  ([f065796](https://github.com/zgeoff/imp/commit/f0657965743df19343d00f7c479ee6838cbfd94d))
- credential connectors through a host-side broker
  ([331b007](https://github.com/zgeoff/imp/commit/331b007aaf8845bd4f3e8e7aed1c2d7043cbd962)), closes
  [#15](https://github.com/zgeoff/imp/issues/15)
- **daemon:** add a zfs storage backend
  ([1d394b9](https://github.com/zgeoff/imp/commit/1d394b96b811890bca969e3795ae70cfa4ee4899))
- **daemon:** add the https settings and the dns providers
  ([c920a3a](https://github.com/zgeoff/imp/commit/c920a3ac74997861a2f12cea3c8c98cfc67806fb))
- **daemon:** authenticate /exec with single-use tickets
  ([6ac6fd4](https://github.com/zgeoff/imp/commit/6ac6fd437fb3495227a090be9d65ce2d4cf4cb85))
- **daemon:** broker credentials for imps through a host-side proxy
  ([0feea06](https://github.com/zgeoff/imp/commit/0feea06cdc14aa776c93aa7d371a6d637b921fb0))
- **daemon:** choose the storage backend by config
  ([92b1bc5](https://github.com/zgeoff/imp/commit/92b1bc5cfd501b61cb96349c46d8c2430ef98d08))
- **daemon:** issue a wildcard certificate with acme dns-01
  ([5aa3396](https://github.com/zgeoff/imp/commit/5aa33966178f156b130220ec3fe138d9887bbb70))
- **daemon:** let wake refuse an imp in error, and tighten exec grants
  ([ee6e8f9](https://github.com/zgeoff/imp/commit/ee6e8f9ab97ec7a29c6fdc9c4c8f46f4b5d91de9))
- **daemon:** list, kill and attach detachable sessions
  ([b501d2d](https://github.com/zgeoff/imp/commit/b501d2d672fafb15d916b8d06b79a4924566a269))
- **daemon:** print the version with impd --version
  ([f066da9](https://github.com/zgeoff/imp/commit/f066da9a4bef780a35e53144ca875ed929a660c3))
- **daemon:** restore snapshots across an upgrade and say why not
  ([4accb37](https://github.com/zgeoff/imp/commit/4accb3700adee6e9754ae7549b5abe2c2f31cbdb))
- **daemon:** serve imps at https://&lt;name&gt;.&lt;domain&gt; on the tailnet
  ([c3478cc](https://github.com/zgeoff/imp/commit/c3478cc0e552d32aafc293ccf633481a5363ce9f))
- **daemon:** serve the dashboard and sign it in with a session cookie
  ([c869535](https://github.com/zgeoff/imp/commit/c869535185ea99001f8f4d2a67cf98a387858bcd))
- **daemon:** use a host-only secure session cookie over https
  ([a0c9558](https://github.com/zgeoff/imp/commit/a0c9558ee6a730e8f985de786ddd89ee7a179ea5))
- **dashboard:** add the web dashboard on tanstack router and the sdk
  ([5ec738f](https://github.com/zgeoff/imp/commit/5ec738fe5cad54d691b4d2ec763648b0131778e0))
- **dashboard:** show an imp's https url first
  ([b6324d6](https://github.com/zgeoff/imp/commit/b6324d659a5185838c80362a4f4eacd299807dbf))
- **deploy:** add upgrade.sh that sleeps imps before the restart
  ([9f541f8](https://github.com/zgeoff/imp/commit/9f541f86df24a477e096d24c2a1bae319adee719))
- detachable sessions
  ([fe475eb](https://github.com/zgeoff/imp/commit/fe475ebc30ec5914e9f707de8a21823715d09526)), closes
  [#13](https://github.com/zgeoff/imp/issues/13)
- **host:** mount a zfs dataset as the data dir
  ([ec9de15](https://github.com/zgeoff/imp/commit/ec9de15547d06b632f92ef0cd3f49721552946eb))
- **host:** open the broker port to guests and filter spoofed sources
  ([4dcfbcf](https://github.com/zgeoff/imp/commit/4dcfbcfc0f82f65081a4505ab64a09813ca68ea3))
- https urls on your own domain
  ([780e522](https://github.com/zgeoff/imp/commit/780e5223184a2afa825d0629d3f536dbb7e6b503)), closes
  [#16](https://github.com/zgeoff/imp/issues/16)
- **mcp:** add an mcp server package with imp tools
  ([74507d1](https://github.com/zgeoff/imp/commit/74507d1ef64a2334fc5aaa624322b8f8c6182624))
- **mcp:** serve imps as mcp tools with imp mcp
  ([15eca71](https://github.com/zgeoff/imp/commit/15eca7115eb4443e8556584ce8766bb78f6a3eb2)), closes
  [#20](https://github.com/zgeoff/imp/issues/20)
- **release:** install the cli with a checked install script
  ([5c35cc8](https://github.com/zgeoff/imp/commit/5c35cc81bdbdc7655990ffb0f53bb7d5143885a4))
- **release:** update the homebrew formula in the tap
  ([9f14870](https://github.com/zgeoff/imp/commit/9f1487071c3c91cbca249b5e30c1d63c96a59312))
- **scripts:** add a kvm probe that fails fast without /dev/kvm
  ([d8493bf](https://github.com/zgeoff/imp/commit/d8493bf761b822a1bd7d21b8735c789459bf25b7))
- **scripts:** let dev.sh use a host image built elsewhere
  ([9dfb983](https://github.com/zgeoff/imp/commit/9dfb9830fcec9046f8947316fa956b23deaadf90))
- upgrade impd without losing imps
  ([e13b0a4](https://github.com/zgeoff/imp/commit/e13b0a41b04f606dcbfa81545d86140e93b6cf56)), closes
  [#10](https://github.com/zgeoff/imp/issues/10)
- web dashboard served by impd
  ([f4a0391](https://github.com/zgeoff/imp/commit/f4a0391cf8ff03a808ca0533ffe9ca74a2fcbc2f)), closes
  [#18](https://github.com/zgeoff/imp/issues/18)
- zfs storage backend
  ([4581294](https://github.com/zgeoff/imp/commit/458129432a65bb3c95eee0b16e513f8c33cf6062)), closes
  [#11](https://github.com/zgeoff/imp/issues/11)

### Bug Fixes

- **agent:** gofmt the session viewer, and gate pushes on the go job
  ([94ab9be](https://github.com/zgeoff/imp/commit/94ab9beb4504f0efc51ca4d77255e69a5c1a1742)), closes
  [#13](https://github.com/zgeoff/imp/issues/13)
- **agent:** keep an unsent exit and bound viewers that stop reading
  ([968c664](https://github.com/zgeoff/imp/commit/968c66468fd083c21298dd45e38a8c69e46eacc0))
- **api:** type exec frames so a browser websocket accepts them
  ([3ee5429](https://github.com/zgeoff/imp/commit/3ee54296d20be015297c4d61fb8b5dcb10ddc961))
- **broker:** keep plain-tunnel tests off the network
  ([58c9a6f](https://github.com/zgeoff/imp/commit/58c9a6f2d8c8030d1405817ea96ef53b55f955f4))
- **cli:** end exec sessions cleanly on every failure and signal
  ([7ed046e](https://github.com/zgeoff/imp/commit/7ed046eb92e295ecf217400f2b3cdba022a46697))
- **client:** bound unread exec output and stop on cancel
  ([eb87eb0](https://github.com/zgeoff/imp/commit/eb87eb014e07fc6b117860e19dd57c747b301df3))
- **client:** make the awake helper one wake call that rides out restarts
  ([9bdb563](https://github.com/zgeoff/imp/commit/9bdb56380221148dfa95985b4eaa5073052b147c))
- **cli:** exit 2 for usage errors and a bad impd url
  ([2f34047](https://github.com/zgeoff/imp/commit/2f340470c361edbc3e362f8c97474e1b54004ec1))
- **cli:** harden host config, the token prompt and --host
  ([6807d78](https://github.com/zgeoff/imp/commit/6807d78ada93fe8caf7ded5a6e9754510b2d39e8))
- **cli:** harden the exec session core and its tests
  ([8a50226](https://github.com/zgeoff/imp/commit/8a502261999718fee7656b65fe7ef06ddeedf45b))
- **cli:** hide the arguments after -- from citty
  ([c839ceb](https://github.com/zgeoff/imp/commit/c839cebc31a3cc2ece59d17bb71b7f962503a664))
- **cli:** keep keys typed while a session attaches again
  ([4bd8f57](https://github.com/zgeoff/imp/commit/4bd8f573e2a0e09160171520572208c4ecac7820))
- **cli:** keep the impd url path prefix and fall back on an empty one
  ([4c1497c](https://github.com/zgeoff/imp/commit/4c1497c1a90953387cb62b0c3df3333cde54f3c9))
- **cli:** make exec and console robust
  ([f6a3a72](https://github.com/zgeoff/imp/commit/f6a3a723d1acb5f11808251fa2347de1224d4092)), closes
  [#42](https://github.com/zgeoff/imp/issues/42)
- **cli:** print the validation issues of a bad request
  ([1cb54ce](https://github.com/zgeoff/imp/commit/1cb54ce755c0ad738014effb0728ae6135e77504))
- **cli:** safer reattach, detach key forms and mode reset
  ([5775105](https://github.com/zgeoff/imp/commit/5775105d95eed5f5b102ae72383b4a801a8c8bf8))
- **cli:** validate arguments and make command output consistent
  ([bea70f4](https://github.com/zgeoff/imp/commit/bea70f45850bc5514eaf4eaedf12ede4d1e9c5c7))
- **daemon:** allow a zfs minor version skew with a warning
  ([cf8362a](https://github.com/zgeoff/imp/commit/cf8362a3dd604628cdc874afefbf0033fedab751))
- **daemon:** build the guest's ca bundle there and retry on failure
  ([38c1c1a](https://github.com/zgeoff/imp/commit/38c1c1a6f5d1c8bb66ae209f1db3f4849c60fedb))
- **daemon:** check the dns api url, the ca file and the test provider
  ([3fa10b8](https://github.com/zgeoff/imp/commit/3fa10b84ecc756ac69e95db094e9a85b0becd7c4))
- **daemon:** drop the snapshot a failed wake loaded
  ([054172f](https://github.com/zgeoff/imp/commit/054172f6959c2a87f1f2cc242d294afd4f122979))
- **daemon:** enforce sleeps every eligible imp when short of budget
  ([aa2ff6a](https://github.com/zgeoff/imp/commit/aa2ff6a086579fb8f0af4a62a0754e27d4a5bfed)), closes
  [#46](https://github.com/zgeoff/imp/issues/46)
- **daemon:** enforce sleeps every eligible imp when short of budget
  ([f69efb8](https://github.com/zgeoff/imp/commit/f69efb82e284e4b469fd57236a432853b0f1c34c)), closes
  [#46](https://github.com/zgeoff/imp/issues/46)
- **daemon:** find an existing acme account before making one
  ([8d1959b](https://github.com/zgeoff/imp/commit/8d1959bee5c266701ab058fc20a80475de338d77))
- **daemon:** harden the dashboard session against imps
  ([ba6f01c](https://github.com/zgeoff/imp/commit/ba6f01ca3bf62ef6100df977fdeac15c3d10e2b1))
- **daemon:** keep a woken vm that will not stop off the disk
  ([89d2e0a](https://github.com/zgeoff/imp/commit/89d2e0a76a1e8074883f8a449a876c782f8ba2cf))
- **daemon:** keep frozen guests out of the zfs reclaim queue
  ([1f9ee54](https://github.com/zgeoff/imp/commit/1f9ee54dd5a2aaf83c49c03cbdcf7abf768590ba))
- **daemon:** never replace a dns record impd did not make
  ([a437046](https://github.com/zgeoff/imp/commit/a437046b9c9b24b4dfbd9ab49e385f92bffa3d46))
- **daemon:** pass the session to the api on the bare domain
  ([69beef4](https://github.com/zgeoff/imp/commit/69beef4997110090858cdad65fcad0f22f5c8699))
- **daemon:** reconcile a creating imp whose vm will not stop
  ([ee4998e](https://github.com/zgeoff/imp/commit/ee4998ead2b044a4260d5cc5cb74faeb627f5034))
- **daemon:** refuse a session on an agent from before sessions
  ([8f4de56](https://github.com/zgeoff/imp/commit/8f4de56e2c17d1bab39dd7772b5d26085471e02f))
- **daemon:** repair crashed image builds and write the marker late
  ([b609842](https://github.com/zgeoff/imp/commit/b609842e07f5be1929299c74fae8e698fa531bf3))
- **daemon:** report an old agent as outdated for every session op
  ([4fd846b](https://github.com/zgeoff/imp/commit/4fd846bd74c676650fe180615fdcf5b19b59a427))
- **daemon:** reuse the acme account by its stored url
  ([53d9895](https://github.com/zgeoff/imp/commit/53d989539ecf3487f57611954fb2045e9b74e30c))
- **daemon:** wait for a zfs reclaim at shutdown and in tests
  ([c03e603](https://github.com/zgeoff/imp/commit/c03e603f95d21050103fb67c2a3abf037f92fc61))
- **dashboard:** clear state on logout and follow an ended session
  ([ad18360](https://github.com/zgeoff/imp/commit/ad183604e51202e09829deb45f9dc691b6cb1b03))
- **dashboard:** never redirect from an unmounted console
  ([fe3a999](https://github.com/zgeoff/imp/commit/fe3a999dffbb998886ac9678c419ca37b9995755))
- **deploy:** stop upgrade.sh when listing imps fails
  ([7689ac2](https://github.com/zgeoff/imp/commit/7689ac240104936dce0761b00ef5ad6afd178bfd))
- **deps:** ignore a node-forge advisory that impd never hits
  ([34fdb45](https://github.com/zgeoff/imp/commit/34fdb45cfd6a8ece49968f80390162fdf535f2d5)), closes
  [#16](https://github.com/zgeoff/imp/issues/16)
- **host:** check guest sources per tap; keep the broker to guests
  ([1c051ee](https://github.com/zgeoff/imp/commit/1c051ee14333da3a07e4e1cb69b73085c83c0104))
- **host:** install dev dependencies in the release compile stage
  ([289fcd8](https://github.com/zgeoff/imp/commit/289fcd889ddd204b4f5645ff8ef71861a5f397d8)), closes
  [#7](https://github.com/zgeoff/imp/issues/7)
- **mcp:** answer a cancelled create, fork or restore
  ([badc37a](https://github.com/zgeoff/imp/commit/badc37adee35496ba98cb8b3f3d54e6558515fd2))
- **mcp:** keep utf-8 characters whole at the output cut
  ([85bcbd8](https://github.com/zgeoff/imp/commit/85bcbd8708a01f42a2dfe79b4fd1b5196bcbf19a))
- **mcp:** kill what is left of a stopped command's group
  ([2f9e0af](https://github.com/zgeoff/imp/commit/2f9e0afedd3ed7181756f1eab0d3984d9b5bbfc1))
- **mcp:** write through symlinks and refuse directories
  ([1da7654](https://github.com/zgeoff/imp/commit/1da7654bc3d5a9869a41675b43e0613789125e8f))
- **net:** drop non-guest broker traffic in raw prerouting
  ([418862c](https://github.com/zgeoff/imp/commit/418862c0da79241f52090aadd75dcbb3a7c53a9a))
- **release:** keep the tap token out of git config, fail on bad binaries
  ([88efc46](https://github.com/zgeoff/imp/commit/88efc4604c26451ed4c47a3abb511df8b5e6943c))
- **release:** make the binary executable before brew runs it
  ([a218b8d](https://github.com/zgeoff/imp/commit/a218b8d83c7b540067864f7faa79383a8ad2f6fe))
- **scripts:** destroy zfs test pools by force and keep stuck files
  ([671381c](https://github.com/zgeoff/imp/commit/671381c8d190241806d4ca4916bf1712d6a7156a))
- show an agent error's code once, and rebuild the dev drive on up
  ([65d3256](https://github.com/zgeoff/imp/commit/65d32565a16f025a6d2a3b463fc6358cd4b7fc47))
