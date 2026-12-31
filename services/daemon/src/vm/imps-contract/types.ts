// How far a dial got when it failed: connecting to the VM's socket, or waiting for the answer to
// its CONNECT.
export type AgentDialStage = 'connecting' | 'awaiting-ok';
