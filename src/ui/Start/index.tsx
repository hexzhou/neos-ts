import { ArrowRightOutlined } from "@ant-design/icons";
import { useTranslation } from "react-i18next";
import { LoaderFunction, useNavigate } from "react-router-dom";
import { useSnapshot } from "valtio";

import { useConfig } from "@/config";
import { AudioActionType, changeScene } from "@/infra/audio";
import { initStore } from "@/stores";
import { LobbyDecoration } from "@/themes";

import styles from "./index.module.scss";

const { assetsPath } = useConfig();

export const loader: LoaderFunction = () => {
  changeScene(AudioActionType.BGM_MENU);
  return null;
};

export const Component: React.FC = () => {
  const { t } = useTranslation("Start");
  const navigate = useNavigate();
  const { progress } = useSnapshot(initStore.sqlite);
  const loadingCards = progress > 0 && progress < 1;

  return (
    <div className={styles.page}>
      <div className={styles.hero}>
        <div className={styles.art} aria-hidden="true">
          <img
            className={styles.sky}
            src={`${assetsPath}/neos-arrival.webp`}
            alt=""
          />
          <div className={styles.ring} />
        </div>
        <LobbyDecoration slot="home" />
        <div className={styles.intro}>
          <img
            className={styles.wordmark}
            src={`${assetsPath}/neos-logo.svg`}
            alt={t("Header:Brand")}
          />
          <h1>{t("Title")}</h1>
          <button
            type="button"
            className={styles.enter}
            onClick={() => navigate("/match")}
          >
            {t("StartGame")}
            {loadingCards ? (
              <span className={styles.progress} aria-hidden="true">
                {Math.max(1, Math.floor(progress * 100))}%
              </span>
            ) : (
              <ArrowRightOutlined aria-hidden="true" />
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
Component.displayName = "Start";
