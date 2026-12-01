import type { Node } from "@/lib/api"
import type { TargetCurrency } from "@/lib/config"
import { CompactList } from "@/components/CompactList"
import { LatencyMatrix } from "@/components/LatencyMatrix"
import { ServerTable } from "@/components/ServerTable"

export function SecondaryViews({
  mode,
  nodes,
  showBilling,
  targetCurrency,
  onOpen,
  onShare,
  onWarmDetail,
}: {
  mode: "compact" | "table" | "matrix"
  nodes: Node[]
  showBilling: boolean
  targetCurrency: TargetCurrency
  onOpen: (id: number) => void
  onShare: (node: Node) => void
  onWarmDetail: () => void
}) {
  if (mode === "compact") {
    return (
      <CompactList
        nodes={nodes}
        showBilling={showBilling}
        targetCurrency={targetCurrency}
        onOpen={onOpen}
        onWarmDetail={onWarmDetail}
      />
    )
  }
  if (mode === "table") {
    return (
      <ServerTable
        nodes={nodes}
        showBilling={showBilling}
        targetCurrency={targetCurrency}
        onOpen={onOpen}
        onShare={onShare}
        onWarmDetail={onWarmDetail}
      />
    )
  }
  return <LatencyMatrix nodes={nodes} onOpen={onOpen} onWarmDetail={onWarmDetail} />
}
