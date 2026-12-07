import { NgModule } from '@angular/core';
import { CommonModule } from '@angular/common';
import { IonicModule } from '@ionic/angular';
import { LocationDisclosurePage } from './location-disclosure.page';
import { LocationDisclosureRoutingModule } from './location-disclosure-routing.module';
import { SharedModule } from '../shared/shared.module';
import { PcdcHeaderComponent } from '../pcdc-header/pcdc-header.component';

@NgModule({
  imports: [
    CommonModule,
    IonicModule,
    LocationDisclosureRoutingModule,
    SharedModule,
  ],
  declarations: [LocationDisclosurePage, PcdcHeaderComponent],
})
export class LocationDisclosurePageModule {}
