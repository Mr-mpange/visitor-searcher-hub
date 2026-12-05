import { Hash, Phone } from "lucide-react";
import { Navbar } from "@/components/layout/Navbar";
import { Footer } from "@/components/layout/Footer";
import { Card, CardContent } from "@/components/ui/card";

const ussdEnabled = import.meta.env.VITE_USSD_ENABLED === "true";
const ussdCode = ussdEnabled ? import.meta.env.VITE_USSD_CODE?.trim() : "";

const UssdBookingPage = () => (
  <div className="min-h-screen bg-background">
    <Navbar />
    <main className="container mx-auto flex min-h-[65vh] items-center justify-center px-4 pt-24 pb-16">
      <Card className="w-full max-w-xl">
        <CardContent className="p-8 text-center">
          <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/10 text-primary">
            {ussdCode ? <Phone className="h-7 w-7" /> : <Hash className="h-7 w-7" />}
          </div>
          <h1 className="mb-3 font-display text-3xl font-bold text-foreground">USSD Booking</h1>
          {ussdCode ? (
            <>
              <p className="mb-5 text-muted-foreground">Dial this code from your mobile phone to browse and send a booking request:</p>
              <a href={`tel:${ussdCode}`} className="inline-flex rounded-xl bg-primary px-6 py-3 text-xl font-bold text-primary-foreground">
                {ussdCode}
              </a>
            </>
          ) : (
            <p className="text-muted-foreground">USSD booking is not available yet. Please use the website to browse stays, rides, and event venues.</p>
          )}
        </CardContent>
      </Card>
    </main>
    <Footer />
  </div>
);

export default UssdBookingPage;
