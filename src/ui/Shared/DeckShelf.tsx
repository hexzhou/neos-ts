import { EditOutlined } from "@ant-design/icons";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router-dom";

import { Button } from "@/ui/controls";

import styles from "./DeckShelf.module.scss";
import { YgoCard } from "./YgoCard";

/** The selected deck preview shared by the lobby and the waiting room. */
export interface DeckShelfDeck {
  readonly deckName: string;
  readonly main: readonly number[];
  readonly extra: readonly number[];
  readonly side: readonly number[];
}

export interface DeckShelfEntry {
  id: string;
  deck: DeckShelfDeck;
}

function DeckShelfCard({ code }: { code: number }) {
  const [failed, setFailed] = useState(false);
  return (
    <YgoCard
      className={styles.art}
      code={code}
      isBack={failed}
      onError={() => setFailed(true)}
    />
  );
}

export function DeckShelf({
  entry,
  returnTo,
  onOpen,
  editable = true,
}: {
  entry: DeckShelfEntry;
  returnTo?: string;
  onOpen?: () => void;
  editable?: boolean;
}) {
  const { t } = useTranslation("Match");
  const deck = entry.deck;
  const content = (
    <>
      <div className={styles.deckIdentity}>
        <h2>{deck.deckName}</h2>
      </div>
      <dl className={styles.counts}>
        {(["main", "extra", "side"] as const).map((section) => (
          <div key={section}>
            <dt>{t(`AIDeckZone_${section}`)}</dt>
            <dd>{deck[section].length}</dd>
          </div>
        ))}
      </dl>
      <div className={styles.cards} aria-hidden="true">
        {[...new Set([...deck.extra, ...deck.main])].slice(0, 4).map((code) => (
          <DeckShelfCard key={code} code={code} />
        ))}
      </div>
    </>
  );
  return (
    <section aria-label={t("SelectedDeck")}>
      {editable ? (
        <Link
          className={styles.deckShelf}
          to="/build"
          state={{ editDeckId: entry.id, ...(returnTo ? { returnTo } : {}) }}
          aria-label={`${t("DeckEdit")} ${deck.deckName}`}
          onClick={onOpen}
        >
          {content}
        </Link>
      ) : (
        <div className={styles.deckShelf}>{content}</div>
      )}
    </section>
  );
}

/** The lobby-style entry to the editor for the currently selected deck. */
export function DeckEditButton({
  deckId,
  returnTo,
  onOpen,
}: {
  deckId?: string;
  returnTo?: string;
  onOpen?: () => void;
}) {
  const { t } = useTranslation("Match");
  const navigate = useNavigate();
  return (
    <Button
      data-testid="deck-edit"
      className={styles.deckEdit}
      icon={<EditOutlined />}
      onClick={() => {
        onOpen?.();
        navigate("/build", {
          state:
            deckId || returnTo ? { editDeckId: deckId, returnTo } : undefined,
        });
      }}
    >
      {t("DeckEdit")}
    </Button>
  );
}
