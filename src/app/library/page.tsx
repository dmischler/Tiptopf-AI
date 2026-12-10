import { LibraryView } from '@/components/library/library-view'
import { listRecipes } from '@/lib/local/store'
import { getSummary } from '@/lib/scan-queue/store'

export const dynamic = 'force-dynamic'

export default async function LibraryPage() {
  const [recipes, scanQueue] = await Promise.all([listRecipes(), getSummary()])

  return <LibraryView initialRecipes={recipes} initialScanQueue={scanQueue} />
}
