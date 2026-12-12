import React from "react";
import { createRoot } from "react-dom/client";
import { IonApp, IonContent, IonPage, setupIonicReact } from "@ionic/react";
import ShowsDiningApp from "./App";

import "@ionic/react/css/core.css";
import "@ionic/react/css/normalize.css";
import "@ionic/react/css/structure.css";
import "@ionic/react/css/typography.css";

setupIonicReact();

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error("The app root element was not found.");
}

createRoot(rootElement).render(
  <React.StrictMode>
    <IonApp>
      <IonPage>
        <IonContent className="ion-padding">
          <ShowsDiningApp />
        </IonContent>
      </IonPage>
    </IonApp>
  </React.StrictMode>,
);
