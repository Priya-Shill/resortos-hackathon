import React, { Component, lazy, Suspense, type ErrorInfo, type ReactNode } from "react";
import {
  IonApp,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonPage,
  IonRouterOutlet,
  IonTitle,
  IonToolbar,
  IonText,
} from "@ionic/react";
import { IonReactRouter } from "@ionic/react-router";
import { Navigate, Route } from "react-router-dom";

const LoyaltyWallet = lazy(() => import("loyaltyWallet/App"));
const ShowsDining = lazy(() => import("showsDining/App"));
const PlayLimits = lazy(() => import("playLimits/App"));

class RemoteErrorBoundary extends Component<
  { section: string; children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error: Error, _info: ErrorInfo) {
    console.error(`The ${this.props.section} remote could not be loaded.`, error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <IonText color="danger">
          <p role="alert">
            {this.props.section} is unavailable. Check that its development server is running.
          </p>
        </IonText>
      );
    }

    return this.props.children;
  }
}

function ShellPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <IonPage>
      <IonHeader>
        <IonToolbar>
          <IonTitle>ResortOS</IonTitle>
        </IonToolbar>
        <IonToolbar>
          <IonButtons>
            <IonButton routerLink="/wallet">Loyalty Wallet</IonButton>
            <IonButton routerLink="/shows-dining">Shows &amp; Dining</IonButton>
            <IonButton routerLink="/play-limits">Play Limits</IonButton>
          </IonButtons>
        </IonToolbar>
      </IonHeader>
      <IonContent className="ion-padding">
        <h1>{title}</h1>
        {children}
      </IonContent>
    </IonPage>
  );
}

function WalletScreen() {
  return (
    <ShellPage title="Loyalty Wallet">
      <RemoteErrorBoundary section="Loyalty Wallet">
        <Suspense fallback={<p role="status">Loading Loyalty Wallet...</p>}>
          <LoyaltyWallet />
        </Suspense>
      </RemoteErrorBoundary>
    </ShellPage>
  );
}

function ShowsDiningScreen() {
  return (
    <ShellPage title="Shows & Dining">
      <RemoteErrorBoundary section="Shows &amp; Dining">
        <Suspense fallback={<p role="status">Loading Shows &amp; Dining...</p>}>
          <ShowsDining />
        </Suspense>
      </RemoteErrorBoundary>
    </ShellPage>
  );
}

function PlayLimitsScreen() {
  return (
    <ShellPage title="Play Limits">
      <RemoteErrorBoundary section="Play Limits">
        <Suspense fallback={<p role="status">Loading Play Limits...</p>}>
          <PlayLimits />
        </Suspense>
      </RemoteErrorBoundary>
    </ShellPage>
  );
}

function WelcomeScreen() {
  return (
    <ShellPage title="Welcome">
      <p>Choose a ResortOS section to continue.</p>
    </ShellPage>
  );
}

export default function App() {
  return (
    <IonApp>
      <IonReactRouter>
        <IonRouterOutlet>
          <Route path="/" element={<WelcomeScreen />} />
          <Route path="/wallet" element={<WalletScreen />} />
          <Route path="/shows-dining" element={<ShowsDiningScreen />} />
          <Route path="/play-limits" element={<PlayLimitsScreen />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </IonRouterOutlet>
      </IonReactRouter>
    </IonApp>
  );
}
